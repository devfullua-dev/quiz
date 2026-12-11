import { exec } from "node:child_process";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Client } from "pg";
import { Agent, fetch as undiciFetch } from "undici";
import { config } from "../src/lib/config";
import type { QuestionDef } from "../src/lib/domain/questions";
import { rng } from "../src/lib/rand";
import type { AnswerKey } from "../src/sim/bot";
import { LivePhone, type FetchLike, type Metrics } from "../src/sim/live-phone";
import { makeQuestions } from "./seed-data";

/**
 * Load test: G games x P participants at once through the load balancer, the way real phones do
 * it (SSE + state reads + answers), with one app instance STOPPED while the Nth question runs and
 * started again N seconds later (20 by default). Afterwards the database is checked for the invariants:
 *
 *  - every phone received every question;
 *  - every answer a phone was told "accepted" is stored, exactly once (no lost, no duplicated answers);
 *  - every stored answer arrived before deadline + 5 s; scores equal the sum of stored points;
 *  - what every phone was shown after each question (points, score, place, gap to the next) equals a
 *    recount from the stored answers;
 *  - every question was ended (ended_at) and every game finished as "completed";
 *  - every phone reached the final screen.
 * It also reports the delay from the host's step to the question appearing on phones (mean / worst).
 *
 * Thousands of connections from ONE Windows/macOS host through Docker Desktop's port forwarding hit
 * its limit (~2 000 concurrent); run it inside the compose network instead:
 *   docker compose --profile load run --rm load      (pnpm load:docker)
 *
 *   pnpm load [--games 2] [--players 1500] [--questions 10] [--limit 25] [--stop-at 5] [--restart-after 20]
 *             [--stop-cmd "docker compose stop app1"] [--start-cmd "docker compose start app1"]
 *             [--base http://localhost:8091] [--report load-report.json]
 *
 * Exit code 1 when an invariant is broken.
 */
const { values } = parseArgs({
  options: {
    base: { type: "string", default: process.env.BASE_URL ?? "http://localhost:8091" },
    games: { type: "string", default: "2" },
    players: { type: "string", default: "1500" },
    questions: { type: "string", default: "10" },
    limit: { type: "string", default: "25" },
    "stop-at": { type: "string", default: "5" },
    "restart-after": { type: "string", default: "20" }, // seconds between stopping and starting the instance
    "stop-cmd": { type: "string", default: process.env.LOAD_STOP_CMD ?? "docker compose stop -t 5 app1" },
    "start-cmd": { type: "string", default: process.env.LOAD_START_CMD ?? "docker compose start app1" },
    "join-spread": { type: "string", default: "20000" },
    report: { type: "string", default: process.env.LOAD_REPORT ?? "load-report.json" },
    seed: { type: "string", default: "2026" },
    "client-connections": { type: "string", default: "800" },
  },
});

const BASE = values.base;
const GAMES = Number(values.games);
const PLAYERS = Number(values.players);
const QUESTIONS = Number(values.questions);
const LIMIT = Number(values.limit);
const STOP_AT = Number(values["stop-at"]); // 1-based question number
const t0 = Date.now();
const since = () => ((Date.now() - t0) / 1000).toFixed(1).padStart(6) + "s";
const say = (msg: string) => console.log(`${since()}  ${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ metrics

class Histo implements Metrics {
  private readonly data = new Map<string, number[]>();
  private readonly codes = new Map<string, Map<string, number>>();
  /** Requests that failed at the client (no response / 5xx) with their time. */
  readonly failures: { t: number; kind: string; status: string }[] = [];
  record(kind: string, ms: number, status: number | "net"): void {
    (this.data.get(kind) ?? this.data.set(kind, []).get(kind))?.push(ms);
    const c = this.codes.get(kind) ?? new Map<string, number>();
    this.codes.set(kind, c);
    c.set(String(status), (c.get(String(status)) ?? 0) + 1);
    if (status === "net" || status >= 500) this.failures.push({ t: Date.now(), kind, status: String(status) });
  }
  summary(): Record<string, { n: number; p50: number; p95: number; p99: number; max: number; status: Record<string, number> }> {
    const out: ReturnType<Histo["summary"]> = {};
    for (const [k, xs] of this.data) {
      const s = [...xs].sort((a, b) => a - b);
      const q = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0);
      out[k] = { n: s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: Math.round(s[s.length - 1] ?? 0), status: Object.fromEntries(this.codes.get(k) ?? []) };
    }
    return out;
  }
}
const metrics = new Histo();

// ------------------------------------------------------------------ fixture quiz

async function fixtureQuiz(db: Client, hostId: number): Promise<number> {
  const key = `load:v1:${QUESTIONS}:${LIMIT}`;
  const found = await db.query<{ id: number }>("SELECT id FROM quizzes WHERE seed_key = $1", [key]);
  if (found.rows[0]) return found.rows[0].id;
  const qs = makeQuestions(rng(77), QUESTIONS).map((q) => ({ ...q, timeLimitSec: LIMIT }));
  const ins = await db.query<{ id: number }>(
    "INSERT INTO quizzes (owner_id, title, topic, seed_key) VALUES ($1, $2, 'Навантаження', $3) RETURNING id",
    [hostId, `Навантаження: ${QUESTIONS} питань по ${LIMIT} с`, key],
  );
  const id = ins.rows[0]?.id as number;
  await db.query(
    `INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec)
     SELECT $1, x.position, x.kind::question_kind, x.text, x.options, x.correct, x.time_limit_sec
     FROM jsonb_to_recordset($2::jsonb) AS x(position int, kind text, text text, options jsonb, correct jsonb, time_limit_sec int)`,
    [id, JSON.stringify(qs.map((d, position) => ({ position, kind: d.kind, text: d.text, options: d.options, correct: d.correct, time_limit_sec: d.timeLimitSec })))],
  );
  return id;
}

async function answerKey(db: Client, gameId: number): Promise<AnswerKey> {
  const rows = await db.query<{ idx: number; kind: QuestionDef["kind"]; options: string[]; correct: QuestionDef["correct"] }>(
    "SELECT idx, kind, options, correct FROM game_questions WHERE game_id = $1",
    [gameId],
  );
  const m = new Map(rows.rows.map((r) => [r.idx, { kind: r.kind, options: r.options, correct: r.correct }]));
  return (idx) => m.get(idx) ?? null;
}

// ------------------------------------------------------------------ host driver

interface HostView {
  phase: string;
  currentIdx: number;
  answered: number;
  activePlayers: number;
  allowed: string[];
  finishReason: string | null;
}

class HostDriver {
  readonly ctl = `load-console-${Math.random().toString(36).slice(2, 10)}`;
  readonly stepAt = new Map<number, number>(); // idx -> time the "start"/"next" step returned
  readonly revealAt = new Map<number, number>(); // idx -> time the host first saw the question ended
  view: HostView | null = null;
  constructor(readonly gameId: number, readonly code: string, private readonly cookie: string) {}

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const t = performance.now();
      try {
        const res = await fetch(BASE + path, {
          ...init,
          headers: { cookie: this.cookie, "x-controller-id": this.ctl, "content-type": "application/json" },
          signal: AbortSignal.timeout(15_000),
        });
        metrics.record("host", performance.now() - t, res.status);
        if (res.status >= 500) throw new Error(String(res.status));
        return { status: res.status, body: await res.json() };
      } catch {
        await sleep(500);
      }
    }
    throw new Error(`host request failed: ${path}`);
  }

  async state(): Promise<HostView> {
    const r = await this.call(`/api/host/games/${this.gameId}`);
    this.view = r.body as HostView;
    return this.view;
  }

  async step(step: string): Promise<boolean> {
    const r = await this.call(`/api/host/games/${this.gameId}/step`, { method: "POST", body: JSON.stringify({ step }) });
    return r.status === 200;
  }
}

// ------------------------------------------------------------------ main

function run(cmd: string): Promise<string> {
  return new Promise((resolve) => exec(cmd, { cwd: process.cwd() }, (err, out, errOut) => resolve(err ? `ERROR ${err.message}` : `${out}${errOut}`.trim())));
}

async function main(): Promise<void> {
  const db = new Client({ connectionString: config.databaseUrl() });
  await db.connect();
  const hostId = (await db.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 1")).rows[0]?.id as number;
  const quizId = await fixtureQuiz(db, hostId);

  const login = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hostId }) });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  if (login.status !== 200 || !cookie) throw new Error(`login failed: HTTP ${login.status}`);

  const hosts: HostDriver[] = [];
  for (let g = 0; g < GAMES; g++) {
    const res = await fetch(BASE + "/api/games", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ quizId }) });
    const b = (await res.json()) as { gameId: number; code: string };
    hosts.push(new HostDriver(b.gameId, b.code, cookie));
  }
  say(`games ${hosts.map((h) => `${h.gameId} (code ${h.code})`).join(", ")}; ${PLAYERS} phones each, ${QUESTIONS} questions x ${LIMIT}s`);
  for (const h of hosts) await h.state(); // take the console lease

  // ---- phones
  const ac = new AbortController();
  const phones: { game: number; phone: LivePhone }[] = [];
  const runs: Promise<void>[] = [];
  const spread = Number(values["join-spread"]);
  // Shared keep-alive pools of the load generator (see LivePhoneOptions): bounded for requests,
  // one long-lived connection per phone for the streams. Request latency includes queueing here.
  const apiDispatcher = new Agent({ connections: Number(values["client-connections"]), keepAliveTimeout: 120_000, keepAliveMaxTimeout: 600_000 });
  const streamDispatcher = new Agent({ keepAliveTimeout: 120_000, keepAliveMaxTimeout: 600_000, bodyTimeout: 0, headersTimeout: 30_000 });
  const seed = Number(values.seed);
  for (const [gi, h] of hosts.entries()) {
    const key = await answerKey(db, h.gameId);
    for (let i = 0; i < PLAYERS; i++) {
      const r = rng(seed * 1_000_003 + gi * 100_000 + i);
      const fast = i % 4 === 0;
      const phone = new LivePhone({
        base: BASE, code: h.code, name: `Гравець ${String(i + 1).padStart(4, "0")}`,
        deviceId: `load-${t0.toString(36)}-${gi}-${String(i).padStart(5, "0")}`,
        rand: r, metrics, answerKey: key,
        reaction: fast ? [0.05, 0.3] : [0.15, 0.85], accuracy: fast ? 0.85 : 0.6,
        skipProb: 0.03, doubleProb: 0.05, signal: ac.signal, apiDispatcher, streamDispatcher,
        fetch: undiciFetch as unknown as FetchLike, // its Agent works only with its own fetch across Node versions
      });
      phones.push({ game: h.gameId, phone });
      runs.push(sleep(Math.floor(((gi * PLAYERS + i) / (GAMES * PLAYERS)) * spread)).then(() => phone.run()));
    }
  }

  // ---- wait for the lobby to fill
  const joinedOf = (gid: number) => phones.filter((p) => p.game === gid && p.phone.token).length;
  const connectedOf = () => phones.filter((p) => p.phone.connected).length;
  for (;;) {
    await sleep(2000);
    const failed = phones.filter((p) => p.phone.joinError).length;
    say(`joined ${hosts.map((h) => joinedOf(h.gameId)).join(" + ")} / ${GAMES * PLAYERS}, live streams ${connectedOf()}, join errors ${failed}`);
    if (hosts.every((h) => joinedOf(h.gameId) + phones.filter((p) => p.game === h.gameId && p.phone.joinError).length >= PLAYERS) && connectedOf() >= phones.length - failed - 5) break;
  }
  const perInstance = (): Record<string, number> => {
    const m: Record<string, number> = {};
    for (const p of phones) if (p.phone.instance) m[p.phone.instance] = (m[p.phone.instance] ?? 0) + 1;
    return m;
  };
  say(`live streams per instance: ${JSON.stringify(perInstance())}`);

  // ---- play: both games in lockstep; stop an instance during question STOP_AT, start it 2 questions later
  const events: { t: number; what: string }[] = [];
  let stoppedAt = 0;
  let startedAt = 0;
  let instanceBackAt = 0;
  const driveGame = async (h: HostDriver) => {
    if (!(await h.step("start"))) throw new Error(`start failed for game ${h.gameId}`);
    h.stepAt.set(0, Date.now());
    let lastIdx = 0;
    for (;;) {
      await sleep(500);
      const v = await h.state();
      if (v.phase === "finished") return;
      if (v.phase === "reveal") {
        if (!h.revealAt.has(v.currentIdx)) h.revealAt.set(v.currentIdx, Date.now());
        await sleep(2000); // the host shows the results for a moment
        if (await h.step("next")) {
          if (v.currentIdx + 1 < QUESTIONS) {
            h.stepAt.set(v.currentIdx + 1, Date.now());
            lastIdx = v.currentIdx + 1;
          }
        }
      } else if (v.phase === "question" || v.phase === "closing") {
        lastIdx = v.currentIdx;
      }
      void lastIdx;
    }
  };
  const chaos = (async () => {
    if (STOP_AT < 1 || STOP_AT > QUESTIONS) return;
    // wait until question STOP_AT has started in every game and answers are flowing
    while (!hosts.every((h) => h.stepAt.has(STOP_AT - 1))) await sleep(200);
    await sleep(Math.max(1000, LIMIT * 1000 * 0.25));
    stoppedAt = Date.now();
    say(`>>> question ${STOP_AT}: ${values["stop-cmd"]}  (streams per instance before: ${JSON.stringify(perInstance())})`);
    events.push({ t: stoppedAt, what: "stop" });
    say(`    ${await run(values["stop-cmd"])}`);
    const afterStop = Date.now();
    while (connectedOf() < phones.filter((p) => p.phone.token).length - 5 && Date.now() - afterStop < 60_000) await sleep(250);
    say(`    all live streams back in ${((Date.now() - stoppedAt) / 1000).toFixed(1)} s after the stop began: ${JSON.stringify(perInstance())}`);
    const restartAfterMs = Number(values["restart-after"]) * 1000;
    if (restartAfterMs > 0) {
      await sleep(Math.max(0, stoppedAt + restartAfterMs - Date.now()));
      startedAt = Date.now();
      events.push({ t: startedAt, what: "start" });
      say(`>>> ${((startedAt - stoppedAt) / 1000).toFixed(1)} s after the stop (question ${(hosts[0]?.view?.currentIdx ?? 0) + 1}): ${values["start-cmd"]}`);
      say(`    ${await run(values["start-cmd"])}`);
      for (let i = 0; i < 120; i++) {
        const seen = new Set<string>();
        for (let k = 0; k < 6; k++) {
          const r = await fetch(BASE + "/api/health").then((x) => x.json() as Promise<{ instance: string; bus: string }>).catch(() => null);
          if (r?.bus === "redis") seen.add(r.instance);
        }
        if (seen.size >= 2) break;
        await sleep(500);
      }
      instanceBackAt = Date.now();
      say(`    both instances serve again after ${((instanceBackAt - startedAt) / 1000).toFixed(1)} s`);
    }
  })();
  const progress = setInterval(() => {
    const h = hosts[0];
    if (h?.view) say(`question ${h.view.currentIdx + 1}/${QUESTIONS} ${h.view.phase.padEnd(8)} answered ${hosts.map((x) => x.view?.answered ?? 0).join(" + ")}, live streams ${connectedOf()} ${JSON.stringify(perInstance())}`);
  }, 5000);
  await Promise.all(hosts.map(driveGame));
  await chaos;
  say("games finished; waiting for phones to see the final screen");
  const deadline = Date.now() + 30_000;
  while (phones.some((p) => p.phone.token && p.phone.finalPhase !== "finished") && Date.now() < deadline) await sleep(500);
  clearInterval(progress);
  ac.abort();
  await Promise.race([Promise.all(runs), sleep(5000)]);

  // ------------------------------------------------------------------ invariants
  const ids = hosts.map((h) => h.gameId);
  const problems: string[] = [];
  const clientAccepted = phones.flatMap((p) => p.phone.answers.filter((a) => a.status === "accepted").map((a) => a.requestId));
  const stored = await db.query<{ request_id: string; player_id: number; idx: number }>(
    "SELECT a.request_id, a.player_id, a.idx FROM answers a JOIN players p ON p.id = a.player_id WHERE p.game_id = ANY($1::int[])",
    [ids],
  );
  const storedIds = new Set(stored.rows.map((r) => r.request_id));
  const lost = clientAccepted.filter((id) => !storedIds.has(id));
  if (lost.length) problems.push(`${lost.length} answers acknowledged as accepted are not stored`);
  const dupPairs = await db.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM (SELECT player_id, idx FROM answers a JOIN players p ON p.id = a.player_id WHERE p.game_id = ANY($1::int[]) GROUP BY 1, 2 HAVING count(*) > 1) x",
    [ids],
  );
  if (dupPairs.rows[0]?.n !== "0") problems.push(`${dupPairs.rows[0]?.n} participant/question pairs with more than one answer`);
  const clientSent = new Set(phones.flatMap((p) => p.phone.answers.map((a) => a.requestId)));
  const unknown = stored.rows.filter((r) => !clientSent.has(r.request_id)).length; // stored, but the phone never heard back
  const late = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM answers a JOIN players p ON p.id = a.player_id
     JOIN game_questions gq ON gq.game_id = p.game_id AND gq.idx = a.idx
     WHERE p.game_id = ANY($1::int[]) AND a.received_at > gq.deadline_at + interval '5 seconds'`,
    [ids],
  );
  if (late.rows[0]?.n !== "0") problems.push(`${late.rows[0]?.n} answers stored after deadline + 5 s`);
  const scoreMismatch = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM players p
     LEFT JOIN (SELECT player_id, sum(points) AS pts, count(*) FILTER (WHERE is_correct) AS ok FROM answers GROUP BY 1) s ON s.player_id = p.id
     WHERE p.game_id = ANY($1::int[]) AND (p.score <> coalesce(s.pts, 0) OR p.correct_count <> coalesce(s.ok, 0))`,
    [ids],
  );
  if (scoreMismatch.rows[0]?.n !== "0") problems.push(`${scoreMismatch.rows[0]?.n} players whose score differs from their stored answers`);
  const games = await db.query<{ id: number; status: string; finish_reason: string | null; ended: string; players: string }>(
    `SELECT g.id, g.status, g.finish_reason,
            (SELECT count(*) FROM game_questions gq WHERE gq.game_id = g.id AND gq.ended_at IS NOT NULL)::text AS ended,
            (SELECT count(*) FROM players p WHERE p.game_id = g.id)::text AS players
     FROM games g WHERE g.id = ANY($1::int[]) ORDER BY g.id`,
    [ids],
  );
  for (const g of games.rows) {
    if (g.status !== "finished" || g.finish_reason !== "completed") problems.push(`game ${g.id}: ${g.status}/${g.finish_reason}`);
    if (Number(g.ended) !== QUESTIONS) problems.push(`game ${g.id}: ${g.ended}/${QUESTIONS} questions ended`);
  }
  const joined = phones.filter((p) => p.phone.token).length;
  if (joined !== GAMES * PLAYERS) problems.push(`${GAMES * PLAYERS - joined} phones could not join`);
  const notFinished = phones.filter((p) => p.phone.token && p.phone.finalPhase !== "finished").length;
  if (notFinished) problems.push(`${notFinished} phones did not reach the final screen`);
  const gaveUp = phones.flatMap((p) => p.phone.answers).filter((a) => a.status === "gave_up").length;
  if (gaveUp) problems.push(`${gaveUp} answers gave up after retries`);

  // every phone received every question
  const missedQuestions = phones.filter((p) => p.phone.token).reduce((n, p) => n + Array.from({ length: QUESTIONS }, (_, i) => i).filter((i) => !p.phone.seenQuestionAt.has(i)).length, 0);
  if (missedQuestions) problems.push(`${missedQuestions} (phone, question) pairs where the phone never received the question`);

  // what phones were shown after each question == recount from the stored answers
  const pts = await db.query<{ game_id: number; name: string; idx: number | null; points: number | null }>(
    `SELECT p.game_id, p.name, a.idx, a.points FROM players p LEFT JOIN answers a ON a.player_id = p.id
     WHERE p.game_id = ANY($1::int[]) AND p.kicked_at IS NULL`,
    [ids],
  );
  type Shown = { points: number; score: number; rank: number; gapToNext: number | null };
  const byGame = new Map<number, Map<string, number[]>>(); // game -> name -> points per question
  for (const r of pts.rows) {
    const g = byGame.get(r.game_id) ?? new Map<string, number[]>();
    byGame.set(r.game_id, g);
    const arr = g.get(r.name) ?? new Array<number>(QUESTIONS).fill(0);
    g.set(r.name, arr);
    if (r.idx !== null && r.points !== null) arr[r.idx] = r.points;
  }
  const recount = new Map<string, Shown>(); // `${game}:${name}:${idx}` -> expected
  for (const [gid, players] of byGame) {
    const cum = new Map<string, number>();
    for (let idx = 0; idx < QUESTIONS; idx++) {
      for (const [name, arr] of players) cum.set(name, (cum.get(name) ?? 0) + (arr[idx] ?? 0));
      const scores = [...cum.values()];
      for (const [name, arr] of players) {
        const mine = cum.get(name) ?? 0;
        const higher = scores.filter((x) => x > mine);
        recount.set(`${gid}:${name}:${idx}`, { points: arr[idx] ?? 0, score: mine, rank: higher.length + 1, gapToNext: higher.length ? Math.min(...higher) - mine : null });
      }
    }
  }
  let resultsSeen = 0;
  const tableMismatches: string[] = [];
  for (const { game, phone } of phones) {
    for (const [idx, shown] of phone.results) {
      resultsSeen++;
      const exp = recount.get(`${game}:${phone.playerName}:${idx}`);
      if (!exp || exp.points !== shown.points || exp.score !== shown.score || exp.rank !== shown.rank || exp.gapToNext !== shown.gapToNext) {
        tableMismatches.push(`${phone.playerName} q${idx + 1}: shown ${JSON.stringify(shown)}, recount ${JSON.stringify(exp ?? null)}`);
      }
    }
  }
  if (tableMismatches.length) problems.push(`${tableMismatches.length} results shown to phones differ from the recount, e.g. ${tableMismatches.slice(0, 3).join(" | ")}`);

  // per question: answers accepted and how fast phones saw the start / the end
  const perQuestion = [];
  const allStartLags: number[] = [];
  for (let idx = 0; idx < QUESTIONS; idx++) {
    const accepted = stored.rows.filter((r) => r.idx === idx).length;
    const lagStart: number[] = [];
    const lagEnd: number[] = [];
    for (const { game, phone } of phones) {
      const h = hosts.find((x) => x.gameId === game);
      const s = h?.stepAt.get(idx);
      const seen = phone.seenQuestionAt.get(idx);
      if (s && seen) lagStart.push(seen - s);
      const rv = h?.revealAt.get(idx);
      const seenEnd = phone.seenRevealAt.get(idx);
      if (rv && seenEnd) lagEnd.push(seenEnd - rv);
    }
    const p = (xs: number[], q: number) => {
      const s = [...xs].sort((a, b) => a - b);
      return Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? NaN);
    };
    const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : NaN);
    allStartLags.push(...lagStart);
    perQuestion.push({ question: idx + 1, accepted, phonesSawStart: lagStart.length, startLagMean: mean(lagStart), startLagP95: p(lagStart, 0.95), startLagMax: lagStart.length ? Math.max(...lagStart) : NaN, phonesSawEnd: lagEnd.length });
  }
  const outage = stoppedAt
    ? metrics.failures.filter((f) => f.t >= stoppedAt - 1000 && f.t <= stoppedAt + 60_000).reduce<Record<string, number>>((m, f) => ((m[`${f.kind}:${f.status}`] = (m[`${f.kind}:${f.status}`] ?? 0) + 1), m), {})
    : {};
  const answerStatus: Record<string, number> = {};
  for (const a of phones.flatMap((p) => p.phone.answers)) answerStatus[a.reason ? `${a.status}:${a.reason}` : a.status] = (answerStatus[a.reason ? `${a.status}:${a.reason}` : a.status] ?? 0) + 1;

  const report = {
    at: new Date(t0).toISOString(),
    durationSec: Math.round((Date.now() - t0) / 1000),
    setup: { base: BASE, games: GAMES, playersPerGame: PLAYERS, questions: QUESTIONS, limitSec: LIMIT, stopAtQuestion: STOP_AT, restartAfterSec: Number(values["restart-after"]), stopCmd: values["stop-cmd"], startCmd: values["start-cmd"] },
    games: games.rows,
    joined,
    answers: { sentByPhones: clientSent.size, status: answerStatus, stored: stored.rows.length, lostAcknowledged: lost.length, storedButUnacknowledged: unknown, retriedRequests: phones.flatMap((p) => p.phone.answers).filter((a) => a.attempts > 1).length },
    liveStreams: { reconnects: phones.reduce((n, p) => n + p.phone.reconnects, 0) },
    outage: { clientFailuresInFirstMinute: outage, instanceBackSec: startedAt ? Math.round((instanceBackAt - startedAt) / 100) / 10 : null },
    questionDelivery: {
      phonesTimesQuestions: GAMES * PLAYERS * QUESTIONS,
      missed: missedQuestions,
      hostStepToPhoneMs: {
        mean: allStartLags.length ? Math.round(allStartLags.reduce((a, b) => a + b, 0) / allStartLags.length) : null,
        max: allStartLags.length ? Math.max(...allStartLags) : null,
        over1s: allStartLags.filter((x) => x > 1000).length,
      },
    },
    shownResults: { checked: resultsSeen, mismatches: tableMismatches.length },
    perQuestion,
    latencyMs: metrics.summary(),
    problems,
    ok: problems.length === 0,
  };
  writeFileSync(values.report, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, perQuestion: undefined }, null, 2));
  console.table(perQuestion);
  say(problems.length ? `FAILED: ${problems.join("; ")}` : `OK: all invariants hold (report: ${values.report})`);
  void events;
  await db.end();
  process.exit(problems.length ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
