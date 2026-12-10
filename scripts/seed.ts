import { createHash } from "node:crypto";
import { Client } from "pg";
import { config } from "../src/lib/config";
import { evaluate, type QuestionDef } from "../src/lib/domain/questions";
import { score } from "../src/lib/domain/scoring";
import { log } from "../src/lib/log";
import { HOSTS, PLAYER_NAMES, PUBLIC_QUIZZES, int, makeAnswer, makeQuestions, pickTopic, quizTitle, rng, shuffle, type Rand } from "./seed-data";

/**
 * Idempotent seed:
 *  - 5 hosts with 3–5 quizzes of 10 questions each (all four question kinds);
 *  - 10 public library quizzes;
 *  - 50 finished games (3–5 players each, ~2 000 answers) whose scores follow src/lib/domain/scoring.
 *
 * Every seeded entity has a stable natural key (host slug / seed_key). Rows are inserted with
 * ON CONFLICT DO NOTHING and children are created only for a freshly inserted parent, so a re-run
 * inserts nothing and never overwrites what a user has edited since. The whole run is one
 * transaction under an advisory lock (two starting containers cannot double-seed).
 *
 * The seed is a setup script, not application traffic: it uses a direct connection without the
 * artificial storage latency (otherwise startup would take minutes), and logs its own duration.
 */
const SEED_LOCK = 7_310_002;
export const SEED_GAMES = 50;

export interface SeedResult {
  hosts: number;
  quizzes: number;
  games: number;
  answers: number;
}

interface SeedOptions {
  databaseUrl?: string;
  games?: number;
}

export async function seed(opts: SeedOptions = {}): Promise<SeedResult> {
  const started = Date.now();
  const client = new Client({ connectionString: opts.databaseUrl ?? config.databaseUrl() });
  await client.connect();
  const res: SeedResult = { hosts: 0, quizzes: 0, games: 0, answers: 0 };
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [SEED_LOCK]);

    // ---- hosts
    const hostIds = new Map<string, number>();
    for (const h of HOSTS) {
      const ins = await client.query<{ id: number }>("INSERT INTO hosts (slug, name) VALUES ($1, $2) ON CONFLICT (slug) DO NOTHING RETURNING id", [h.slug, h.name]);
      if (ins.rowCount) res.hosts++;
      const row = await client.query<{ id: number }>("SELECT id FROM hosts WHERE slug = $1", [h.slug]);
      hostIds.set(h.slug, (row.rows[0] as { id: number }).id);
    }

    // ---- quizzes (host-owned + public)
    const r = rng(20261210);
    const hostQuizzes: { key: string; hostSlug: string; title: string }[] = [];
    for (const h of HOSTS) {
      for (let i = 0; i < h.quizzes; i++) {
        const topic = pickTopic(r);
        const key = `quiz:${h.slug}:${i}`;
        const title = quizTitle(r, topic);
        const questions = makeQuestions(r);
        if (await insertQuiz(client, { key, ownerId: hostIds.get(h.slug) ?? null, title, topic, isPublic: false, questions })) res.quizzes++;
        hostQuizzes.push({ key, hostSlug: h.slug, title });
      }
    }
    for (const [i, p] of PUBLIC_QUIZZES.entries()) {
      const questions = makeQuestions(r);
      if (await insertQuiz(client, { key: `public:${i}`, ownerId: null, title: p.title, topic: p.topic, isPublic: true, questions })) res.quizzes++;
    }

    // ---- finished games with players and answers
    const gamesTotal = opts.games ?? SEED_GAMES;
    const now = Date.now();
    for (let g = 0; g < gamesTotal; g++) {
      const gr = rng(1000 + g); // per-game stream: game g is the same regardless of other games
      const quiz = hostQuizzes[g % hostQuizzes.length] as (typeof hostQuizzes)[number];
      const inserted = await insertGame(client, gr, g, quiz, hostIds.get(quiz.hostSlug) as number, now - (gamesTotal - g) * 86_400_000);
      if (inserted !== null) {
        res.games++;
        res.answers += inserted;
      }
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
  log.info("seed.done", { inserted: res, ms: Date.now() - started });
  return res;
}

async function insertQuiz(
  c: Client,
  q: { key: string; ownerId: number | null; title: string; topic: string; isPublic: boolean; questions: QuestionDef[] },
): Promise<boolean> {
  const ins = await c.query<{ id: number }>(
    "INSERT INTO quizzes (owner_id, title, topic, is_public, seed_key) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (seed_key) DO NOTHING RETURNING id",
    [q.ownerId, q.title, q.topic, q.isPublic, q.key],
  );
  const id = ins.rows[0]?.id;
  if (id === undefined) return false;
  await c.query(
    `INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec, image_url)
     SELECT $1, x.position, x.kind::question_kind, x.text, x.options, x.correct, x.time_limit_sec, x.image_url
     FROM jsonb_to_recordset($2::jsonb) AS x(position int, kind text, text text, options jsonb, correct jsonb, time_limit_sec int, image_url text)`,
    [id, JSON.stringify(q.questions.map((d, position) => ({ position, kind: d.kind, text: d.text, options: d.options, correct: d.correct, time_limit_sec: d.timeLimitSec, image_url: d.imageUrl })))],
  );
  return true;
}

const hashToken = (s: string) => createHash("sha256").update(s).digest("hex");

/** Returns the number of answers inserted, or null when the game already existed. */
async function insertGame(c: Client, r: Rand, g: number, quiz: { key: string; title: string }, hostId: number, startMs: number): Promise<number | null> {
  const qs = await c.query<{ id: number; kind: QuestionDef["kind"]; text: string; options: string[]; correct: QuestionDef["correct"]; time_limit_sec: number; image_url: string | null }>(
    "SELECT q.id, q.kind, q.text, q.options, q.correct, q.time_limit_sec, q.image_url FROM questions q JOIN quizzes z ON z.id = q.quiz_id WHERE z.seed_key = $1 ORDER BY q.position",
    [quiz.key],
  );
  const quizRow = await c.query<{ id: number }>("SELECT id FROM quizzes WHERE seed_key = $1", [quiz.key]);
  const questions = qs.rows;
  const code = String(100000 + Math.floor(r() * 900000));

  // Timeline: each question = its limit + 12 s of reveal.
  let t = startMs + 60_000;
  const timeline = questions.map((q) => {
    const startedAt = t;
    const deadline = startedAt + q.time_limit_sec * 1000;
    t = deadline + 12_000;
    return { startedAt, deadline };
  });

  const ins = await c.query<{ id: number }>(
    `INSERT INTO games (quiz_id, host_id, title, code, status, join_open, current_idx, question_count, state_version,
                        last_host_action_at, started_at, finished_at, finish_reason, seed_key, created_at)
     VALUES ($1, $2, $3, $4, 'finished', false, $5, $6, $7, $8, $9, $8, 'completed', $10, $11)
     ON CONFLICT (seed_key) DO NOTHING RETURNING id`,
    [quizRow.rows[0]?.id ?? null, hostId, quiz.title, code, questions.length - 1, questions.length, questions.length * 2 + 2,
      new Date(t), new Date(startMs + 60_000), `game:${g}`, new Date(startMs)],
  );
  const gameId = ins.rows[0]?.id;
  if (gameId === undefined) return null;

  await c.query(
    `INSERT INTO game_questions (game_id, idx, source_question_id, kind, text, options, correct, time_limit_sec, image_url, started_at, deadline_at, ended_at)
     SELECT $1, x.idx, x.source_question_id, x.kind::question_kind, x.text, x.options, x.correct, x.time_limit_sec, x.image_url, x.started_at, x.deadline_at, x.deadline_at
     FROM jsonb_to_recordset($2::jsonb) AS x(idx int, source_question_id int, kind text, text text, options jsonb, correct jsonb, time_limit_sec int, image_url text, started_at timestamptz, deadline_at timestamptz)`,
    [gameId, JSON.stringify(questions.map((q, idx) => ({
      idx, source_question_id: q.id, kind: q.kind, text: q.text, options: q.options, correct: q.correct, time_limit_sec: q.time_limit_sec, image_url: q.image_url,
      started_at: new Date(timeline[idx]?.startedAt ?? 0).toISOString(), deadline_at: new Date(timeline[idx]?.deadline ?? 0).toISOString(),
    })))],
  );

  // Players: 3, 4 or 5 per game (avg 4 -> ~2 000 answers across 50 games).
  const nPlayers = 3 + (g % 3);
  const names = shuffle(r, PLAYER_NAMES).slice(0, nPlayers);
  const players = names.map((name, i) => ({ name, skill: 0.35 + r() * 0.55, device: `seed-device-${g}-${i}`, token: hashToken(`seed-token-${g}-${i}`) }));
  const views: { player: number; idx: number; shown_at: string }[] = [];
  const answers: { player: number; idx: number; payload: unknown; is_correct: boolean; points: number; streak: number; shown_at: string; received_at: string; elapsed_ms: number }[] = [];
  const totals = players.map(() => ({ score: 0, streak: 0, correct: 0, lastSeen: startMs }));

  questions.forEach((q, idx) => {
    const tl = timeline[idx] as { startedAt: number; deadline: number };
    const limitMs = q.time_limit_sec * 1000;
    players.forEach((p, pi) => {
      const tot = totals[pi] as (typeof totals)[number];
      const shown = tl.startedAt + int(r, 40, 400);
      views.push({ player: pi, idx, shown_at: new Date(shown).toISOString() });
      if (r() < 0.04) {
        tot.streak = 0; // did not answer in time
        return;
      }
      const elapsed = Math.round(limitMs * (0.1 + r() * 0.85));
      const payload = makeAnswer(r, q, r() < p.skill);
      const ev = evaluate(q, payload);
      const s = score({ correct: ev.correct, closeness: ev.closeness, elapsedMs: elapsed, limitMs, prevStreak: tot.streak });
      tot.score += s.points;
      tot.streak = s.streak;
      if (ev.correct) tot.correct++;
      tot.lastSeen = shown + elapsed;
      answers.push({ player: pi, idx, payload, is_correct: ev.correct, points: s.points, streak: s.streak, shown_at: new Date(shown).toISOString(), received_at: new Date(shown + elapsed).toISOString(), elapsed_ms: elapsed });
    });
  });

  const pRows = await c.query<{ id: number; device_id: string }>(
    `INSERT INTO players (game_id, name, name_key, device_id, token_hash, score, streak, correct_count, joined_at, last_seen_at)
     SELECT $1, x.name, lower(x.name), x.device_id, x.token_hash, x.score, x.streak, x.correct_count, x.joined_at, x.last_seen_at
     FROM jsonb_to_recordset($2::jsonb) AS x(name text, device_id text, token_hash text, score int, streak int, correct_count int, joined_at timestamptz, last_seen_at timestamptz)
     RETURNING id, device_id`,
    [gameId, JSON.stringify(players.map((p, i) => ({
      name: p.name, device_id: p.device, token_hash: p.token, score: totals[i]?.score ?? 0, streak: totals[i]?.streak ?? 0,
      correct_count: totals[i]?.correct ?? 0, joined_at: new Date(startMs + 5_000 * (i + 1)).toISOString(), last_seen_at: new Date(totals[i]?.lastSeen ?? startMs).toISOString(),
    })))],
  );
  const idByDevice = new Map(pRows.rows.map((row) => [row.device_id, row.id]));
  const pid = (pi: number) => idByDevice.get((players[pi] as (typeof players)[number]).device) as number;

  await c.query(
    `INSERT INTO question_views (game_id, player_id, idx, shown_at)
     SELECT $1, x.player_id, x.idx, x.shown_at FROM jsonb_to_recordset($2::jsonb) AS x(player_id int, idx int, shown_at timestamptz)`,
    [gameId, JSON.stringify(views.map((v) => ({ player_id: pid(v.player), idx: v.idx, shown_at: v.shown_at })))],
  );
  await c.query(
    `INSERT INTO answers (game_id, player_id, idx, payload, is_correct, points, streak, shown_at, received_at, elapsed_ms)
     SELECT $1, x.player_id, x.idx, x.payload, x.is_correct, x.points, x.streak, x.shown_at, x.received_at, x.elapsed_ms
     FROM jsonb_to_recordset($2::jsonb) AS x(player_id int, idx int, payload jsonb, is_correct boolean, points int, streak int, shown_at timestamptz, received_at timestamptz, elapsed_ms int)`,
    [gameId, JSON.stringify(answers.map((a) => ({ ...a, player_id: pid(a.player) })))],
  );
  return answers.length;
}

const isMain = process.argv[1] !== undefined && /seed\.(ts|mjs|js)$/.test(process.argv[1]);
if (isMain) {
  seed().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
}
