import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as csvRoute } from "../src/app/api/games/[id]/csv/route";
import { GET as periodCsvRoute } from "../src/app/api/games/csv/route";
import { POST as controlRoute } from "../src/app/api/host/games/[id]/control/route";
import { POST as stepRoute } from "../src/app/api/host/games/[id]/step/route";
import { GET as screenRoute } from "../src/app/api/screen/[code]/route";
import { closePool } from "../src/lib/db";
import { createGameFromQuiz } from "../src/lib/domain/games";
import {
  ALLOWED,
  AUTO_FINISH_MS,
  finishInactiveGames,
  hostGameState,
  hostStep,
  LEASE_MS,
  setJoinOpen,
  takeControl,
  type HostStep,
} from "../src/lib/domain/host";
import { joinGame, playerState, submitAnswer } from "../src/lib/domain/play";
import type { QuestionDef } from "../src/lib/domain/questions";
import { answersCsv, csvField, gameReport } from "../src/lib/domain/report";
import { screenState } from "../src/lib/domain/screen";
import { closeIfAllAnswered } from "../src/lib/domain/timers";
import { closeRedis } from "../src/lib/redis";
import type { HostSession } from "../src/lib/session";
import { cookieFor, req } from "./helpers/route-api";

const url = process.env.TEST_DATABASE_URL as string;
let c: Client;
let A: HostSession;
let B: HostSession;
const C1 = "console-one-1";
const C2 = "console-two-2";

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  const hosts = (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 2")).rows;
  A = { hostId: hosts[0]?.id as number, name: "A", sid: "a" };
  B = { hostId: hosts[1]?.id as number, name: "B", sid: "b" };
});
afterAll(async () => {
  await c.end();
  await closePool();
  await closeRedis();
});

const QUESTIONS: QuestionDef[] = [
  { kind: "single", text: "Столиця України?", options: ["Львів", "Київ", "Одеса", "Харків"], correct: [1], timeLimitSec: 20, imageUrl: null },
  { kind: "multi", text: "Парні?", options: ["2", "3", "4"], correct: [0, 2], timeLimitSec: 20, imageUrl: null },
  { kind: "number", text: "Скільки?", options: [], correct: { value: 100, tolerance: 10 }, timeLimitSec: 20, imageUrl: null },
];

async function makeGame(owner: HostSession = A): Promise<{ id: number; code: string }> {
  const quiz = (await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title) VALUES ($1, 'Пульт') RETURNING id", [owner.hostId])).rows[0]?.id as number;
  for (const [i, q] of QUESTIONS.entries()) {
    await c.query("INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
      quiz, i, q.kind, q.text, JSON.stringify(q.options), JSON.stringify(q.correct), q.timeLimitSec,
    ]);
  }
  const r = await createGameFromQuiz(owner, quiz);
  if (!r.ok) throw new Error(r.reason);
  return { id: r.gameId, code: r.code };
}

const dev = () => randomUUID().replace(/-/g, "");
async function join(code: string, name: string) {
  const r = await joinGame({ code, name, deviceId: dev() }, { nowMs: Date.now(), ip: `10.9.${Math.floor(Math.random() * 250)}.1` });
  if (!r.ok) throw new Error(r.error);
  return r;
}
const step = (g: { id: number }, s: HostStep, at: number, ctl = C1, who = A) => hostStep(who, g.id, s, at, ctl);

/** Every key anywhere in a value. */
function allKeys(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      allKeys(x, out);
    }
  }
  return out;
}

// =================================================================== state machine

describe("host state machine: only allowed steps", () => {
  const ALL: HostStep[] = ["start", "pause", "resume", "close", "next", "finish"];

  it("in every phase exactly the allowed steps are accepted", async () => {
    // lobby
    let g = await makeGame();
    await join(g.code, "Гравець");
    await join(g.code, "Другий");
    let T = Date.now();
    await hostGameState(A, g.id, T, C1);
    for (const s of ALL.filter((x) => !ALLOWED.lobby.includes(x))) expect((await step(g, s, T)).ok, `lobby ${s}`).toBe(false);
    expect((await step(g, "start", T)).ok).toBe(true);
    // question
    for (const s of ALL.filter((x) => !ALLOWED.question.includes(x))) expect((await step(g, s, T + 100)).ok, `question ${s}`).toBe(false);
    expect((await step(g, "pause", T + 1000)).ok).toBe(true);
    // paused
    for (const s of ALL.filter((x) => !ALLOWED.paused.includes(x))) expect((await step(g, s, T + 2000)).ok, `paused ${s}`).toBe(false);
    expect((await step(g, "resume", T + 3000)).ok).toBe(true);
    expect((await step(g, "close", T + 4000)).ok).toBe(true);
    // reveal
    for (const s of ALL.filter((x) => !ALLOWED.reveal.includes(x))) expect((await step(g, s, T + 5000)).ok, `reveal ${s}`).toBe(false);
    expect((await step(g, "finish", T + 6000)).ok).toBe(true);
    // finished
    for (const s of ALL) expect((await step(g, s, T + 7000)).ok, `finished ${s}`).toBe(false);
    expect((await hostGameState(A, g.id, T + 7000))?.finishReason).toBe("host");

    // "next" on the last question finishes the game as completed
    g = await makeGame();
    await join(g.code, "Х");
    T = Date.now();
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    for (let i = 1; i <= QUESTIONS.length; i++) {
      await step(g, "close", T + i * 1000);
      expect((await step(g, "next", T + i * 1000 + 500)).ok).toBe(true);
    }
    const end = await hostGameState(A, g.id, T + 10_000);
    expect(end).toMatchObject({ phase: "finished", finishReason: "completed", allowed: [] });
  });

  it("rejected steps are logged and do not change the game", async () => {
    const g = await makeGame();
    await hostGameState(A, g.id, Date.now(), C1);
    const before = await hostGameState(A, g.id, Date.now());
    expect(await step(g, "next", Date.now())).toEqual({ ok: false, reason: "not_allowed" });
    expect((await hostGameState(A, g.id, Date.now()))?.version).toBe(before?.version);
  });

  it("a double click applies a step once", async () => {
    const g = await makeGame();
    await join(g.code, "Гравець");
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    const results = await Promise.all([step(g, "start", T), step(g, "start", T), step(g, "start", T)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await hostGameState(A, g.id, T))?.currentIdx).toBe(0);
  });

  it("a step racing the 'everyone answered' materialisation is not lost; a double 'next' still moves one question", async () => {
    const g = await makeGame();
    const p = await join(g.code, "Гравець");
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    await playerState(p.token, T);
    await submitAnswer(p.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "r" }, { nowMs: T + 1000 });
    await closeIfAllAnswered(g.id, 0, T + 1000); // whichever of this and the answer's background check wins
    // Deterministic race: a non-host bump of state_version (what the timer / all-answered check does)
    // commits AFTER the host step has read the version and BEFORE its conditional UPDATE runs.
    await c.query("BEGIN");
    await c.query("UPDATE games SET state_version = state_version + 1 WHERE id = $1", [g.id]); // holds the row lock
    const pending = step(g, "next", T + 1500);
    await new Promise((r) => setTimeout(r, 300)); // the step has loaded and now waits on the row lock
    await c.query("COMMIT");
    expect((await pending).ok).toBe(true);
    expect(await hostGameState(A, g.id, T + 1600)).toMatchObject({ phase: "question", currentIdx: 1 });

    // reveal of question 2, then two "next" at once: exactly one applies, question 3 is not skipped
    await step(g, "close", T + 2000);
    const both = await Promise.all([step(g, "next", T + 3000), step(g, "next", T + 3000)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect((await hostGameState(A, g.id, T + 3100))?.currentIdx).toBe(2);
  });

  it("over HTTP: unknown step 400, wrong phase 409, no console id 400, other host 404", async () => {
    const g = await makeGame();
    const ctx = () => ({ params: Promise.resolve({ id: String(g.id) }) });
    const call = (body: unknown, headers: Record<string, string> = { "x-controller-id": C1 }, who = A) =>
      stepRoute(req(`/api/host/games/${g.id}/step`, { method: "POST", cookie: cookieFor(who), body: JSON.stringify(body), headers }), ctx());
    await hostGameState(A, g.id, Date.now(), C1);
    expect((await call({ step: "explode" })).status).toBe(400);
    const wrong = await call({ step: "pause" });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as { reason: string }).reason).toBe("not_allowed");
    expect((await call({ step: "start" }, {})).status).toBe(400);
    expect((await call({ step: "start" }, { "x-controller-id": C1 }, B)).status).toBe(404);
  });
});

// =================================================================== controller lease

describe("controller lease: one console at a time", () => {
  it("the first console controls; another device only watches until it takes over", async () => {
    const g = await makeGame();
    await join(g.code, "Гравець");
    const T = Date.now();
    expect((await hostGameState(A, g.id, T, C1))?.controller).toBe("you");
    expect((await hostGameState(A, g.id, T + 1000, C2))?.controller).toBe("other");
    expect(await step(g, "start", T + 1000, C2)).toEqual({ ok: false, reason: "not_controller" });
    expect((await setJoinOpen(A, g.id, false, T + 1000, C2)).ok).toBe(false);

    // explicit takeover
    expect((await takeControl(A, g.id, C2, T + 2000)).ok).toBe(true);
    expect((await hostGameState(A, g.id, T + 2500, C1))?.controller).toBe("other");
    expect(await step(g, "start", T + 2500, C1)).toEqual({ ok: false, reason: "not_controller" });
    expect((await step(g, "start", T + 2500, C2)).ok).toBe(true);
    // another host cannot take it
    expect((await takeControl(B, g.id, "intruder-console", T + 3000)).ok).toBe(false);
  });

  it("a console that went silent loses the lease after the timeout; a live one keeps it", async () => {
    const g = await makeGame();
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    // C1 keeps polling (heartbeat renews the lease) -> C2 stays a viewer
    for (let t = T + 4000; t < T + LEASE_MS * 2; t += 4000) await hostGameState(A, g.id, t, C1);
    expect((await hostGameState(A, g.id, T + LEASE_MS * 2, C2))?.controller).toBe("other");
    // C1 stops polling: after the timeout C2 gets the console automatically
    expect((await hostGameState(A, g.id, T + LEASE_MS * 4, C2))?.controller).toBe("you");
  });

  it("over HTTP: take control", async () => {
    const g = await makeGame();
    await hostGameState(A, g.id, Date.now(), C1);
    const res = await controlRoute(req(`/api/host/games/${g.id}/control`, { method: "POST", cookie: cookieFor(A), headers: { "x-controller-id": C2 } }), { params: Promise.resolve({ id: String(g.id) }) });
    expect(res.status).toBe(200);
    expect((await hostGameState(A, g.id, Date.now(), C2))?.controller).toBe("you");
  });
});

// =================================================================== pause

describe("pause keeps the remaining time and does not cost participants points", () => {
  it("pause -> phones see a pause, answers wait; resume -> same time left, speed measured without the pause", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Аня");
    const b = await join(g.code, "Богдан");
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    await playerState(a.token, T + 1000); // Аня sees the question at +1 s
    await playerState(b.token, T + 1000);
    expect((await step(g, "pause", T + 5000)).ok).toBe(true);

    const host = await hostGameState(A, g.id, T + 30_000, C1);
    expect(host).toMatchObject({ phase: "paused", pausedRemainingMs: 15_000, remainingMs: null });
    const phone = await playerState(a.token, T + 30_000);
    expect(phone?.phase).toBe("paused");
    expect(await submitAnswer(a.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "p1" }, { nowMs: T + 30_000 })).toEqual({ status: "rejected", reason: "paused" });
    // 60 s pause: the original deadline (T+20 s) passes, the question must still be open after resume
    expect((await step(g, "resume", T + 65_000)).ok).toBe(true);
    const resumed = await hostGameState(A, g.id, T + 65_000, C1);
    expect(resumed).toMatchObject({ phase: "question", remainingMs: 15_000 });
    expect((await playerState(a.token, T + 70_000))?.phase).toBe("question");

    // Аня saw it at +1 s: 4 s before the pause + 3 s after it = 7 s of question time -> speed 0.65 -> 825
    expect((await submitAnswer(a.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "p2" }, { nowMs: T + 68_000 }))?.status).toBe("accepted");
    const row = (await c.query<{ elapsed_ms: number; points: number }>("SELECT elapsed_ms, points FROM answers WHERE player_id = $1", [a.playerId])).rows[0];
    expect(row).toEqual({ elapsed_ms: 7000, points: 825 }); // not 67 s: the 60 s pause is not counted
    // new deadline: resume + 15 s
    expect((await hostGameState(A, g.id, T + 80_001, C1))?.phase).toBe("closing");
  });
});

// =================================================================== close / finish / auto-finish

describe("ending questions and games", () => {
  it("an answer racing the host's 'close' is never stored after the results are out", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Аня");
    await join(g.code, "Богдан");
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    await playerState(a.token, T);
    // The host's close commits AFTER the answer has read the question as open and BEFORE it inserts.
    await c.query("BEGIN");
    await c.query("UPDATE games SET status = 'reveal', state_version = state_version + 1 WHERE id = $1", [g.id]);
    const pending = submitAnswer(a.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "late" }, { nowMs: T + 1000 });
    await new Promise((r) => setTimeout(r, 300)); // the answer has passed its checks and waits on the game row
    await c.query("COMMIT");
    expect(await pending).toEqual({ status: "rejected", reason: "too_late" });
    const n = (await c.query<{ n: string }>("SELECT count(*)::text AS n FROM answers WHERE player_id = $1", [a.playerId])).rows[0]?.n;
    expect(n).toBe("0");
    expect((await c.query<{ score: number }>("SELECT score FROM players WHERE id = $1", [a.playerId])).rows[0]?.score).toBe(0);
  });

  it("closing a question early shows results at once and refuses later answers", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Рання");
    await join(g.code, "Пізній");
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    await playerState(a.token, T + 500);
    await submitAnswer(a.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "x" }, { nowMs: T + 1000 });
    expect((await step(g, "close", T + 2000)).ok).toBe(true);
    expect((await playerState(a.token, T + 2100))?.result?.correct).toBe(true);
    const late = await join(g.code, "Ще");
    expect((await submitAnswer(late.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "y" }, { nowMs: T + 2200 }))?.status).toBe("rejected");
  });

  it("finishing mid-question: phones see the end, the code admits no one", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Аня");
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    expect((await step(g, "finish", T + 3000)).ok).toBe(true);
    expect((await playerState(a.token, T + 3100))?.phase).toBe("finished");
    expect(await joinGame({ code: g.code, name: "Новий", deviceId: dev() }, { nowMs: T + 3200, ip: "10.1.1.1" })).toMatchObject({ ok: false, error: "not_found" });
  });

  it("10 minutes without host actions finish the game automatically (any reader triggers it, once)", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Аня");
    const T = Date.now();
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T); // last host action at T
    // polling is not an action
    for (let t = T + 60_000; t < T + AUTO_FINISH_MS; t += 120_000) await hostGameState(A, g.id, t, C1);
    expect((await hostGameState(A, g.id, T + AUTO_FINISH_MS - 1000, C1))?.phase).not.toBe("finished");
    // the phone is the first to look after 10 minutes
    expect((await playerState(a.token, T + AUTO_FINISH_MS + 1000))?.phase).toBe("finished");
    const v = await hostGameState(A, g.id, T + AUTO_FINISH_MS + 2000, C1);
    expect(v).toMatchObject({ phase: "finished", finishReason: "inactive" });

    // a host action resets the clock
    const g2 = await makeGame();
    await join(g2.code, "Борис");
    await hostGameState(A, g2.id, T, C1);
    await step(g2, "start", T);
    expect((await step(g2, "next", T + 9 * 60_000)).ok).toBe(true); // the question ended long ago -> next one
    expect((await hostGameState(A, g2.id, T + 15 * 60_000, C1))?.phase).not.toBe("finished");
    // the sweep finishes it once it is idle long enough, and only once
    const swept = await finishInactiveGames(T + 9 * 60_000 + AUTO_FINISH_MS + 1);
    expect(swept).toContain(g2.id);
    expect(await finishInactiveGames(T + 9 * 60_000 + AUTO_FINISH_MS + 2)).not.toContain(g2.id);
    expect((await screenState(g2.code, T + 30 * 60_000))?.phase).toBe("finished");
  });
});

// =================================================================== big screen

describe("big screen", () => {
  it("lobby: code and names; question: no answer key and no scores; reveal: answer, votes, top list", async () => {
    const g = await makeGame();
    const ps = [await join(g.code, "Аня"), await join(g.code, "Богдан"), await join(g.code, "Віра"), await join(g.code, "Гліб")];
    const T = Date.now();
    const lobby = await screenState(g.code, T);
    expect(lobby?.phase).toBe("lobby");
    expect(lobby?.lobby?.total).toBe(4);
    expect([...(lobby?.lobby?.names ?? [])].sort()).toEqual(["Аня", "Богдан", "Віра", "Гліб"]);

    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    for (const p of ps) await playerState(p.token, T + 500);
    const answers = [[1], [1], [0], [3]];
    for (const [i, p] of ps.slice(0, 3).entries()) {
      await submitAnswer(p.token, { idx: 0, payload: { kind: "choice", indexes: answers[i] }, requestId: `s${i}` }, { nowMs: T + 1000 + i * 1000 });
    }
    const running = await screenState(g.code, T + 5000);
    expect(running).toMatchObject({ phase: "question", answered: 3, activePlayers: 4, leaderboard: null, reveal: null });
    expect(running?.question?.text).toBe("Столиця України?");
    const keys = allKeys(running);
    for (const k of ["correct", "correctAnswer", "score", "points", "leaderboard_rows"]) expect(keys.has(k), k).toBe(false);

    await submitAnswer((ps[3] as typeof ps[0]).token, { idx: 0, payload: { kind: "choice", indexes: [3] }, requestId: "s3" }, { nowMs: T + 6000 });
    const shown = await screenState(g.code, T + 7000);
    expect(shown?.phase).toBe("reveal");
    expect(shown?.reveal).toEqual({ correctAnswer: { kind: "choice", indexes: [1] }, distribution: [1, 2, 0, 1], correct: 2, answered: 4 });
    expect(shown?.leaderboard?.map((r) => [r.rank, r.name])).toEqual([[1, "Аня"], [2, "Богдан"], [3, "Віра"], [3, "Гліб"]]);
  });

  it("unknown code -> 404; a finished game stays visible under its code", async () => {
    expect((await screenRoute(req("/api/screen/000000"), { params: Promise.resolve({ code: "000000" }) })).status).toBe(404);
    expect((await screenRoute(req("/api/screen/abc"), { params: Promise.resolve({ code: "abc" }) })).status).toBe(404);
    const g = await makeGame();
    await hostGameState(A, g.id, Date.now(), C1);
    await step(g, "finish", Date.now());
    const res = await screenRoute(req(`/api/screen/${g.code}`), { params: Promise.resolve({ code: g.code }) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { phase: string }).phase).toBe("finished");
  });
});

// =================================================================== report and CSV

async function playedGame() {
  const g = await makeGame();
  const a = await join(g.code, "=HYPERLINK(\"x\")");
  const b = await join(g.code, "Олег, \"Шеф\"");
  const T = Date.now();
  await hostGameState(A, g.id, T, C1);
  await step(g, "start", T);
  await playerState(a.token, T);
  await playerState(b.token, T);
  await submitAnswer(a.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "a0", clientTs: T + 120_000 }, { nowMs: T + 2000 });
  await submitAnswer(b.token, { idx: 0, payload: { kind: "choice", indexes: [0] }, requestId: "b0" }, { nowMs: T + 4000 });
  await step(g, "next", T + 5000);
  await playerState(a.token, T + 5000);
  await submitAnswer(a.token, { idx: 1, payload: { kind: "choice", indexes: [2, 0] }, requestId: "a1" }, { nowMs: T + 7000 });
  await step(g, "close", T + 8000);
  await step(g, "next", T + 9000);
  await step(g, "finish", T + 10_000);
  return g;
}

describe("report and streaming CSV", () => {
  it("report: final table and per-question statistics, owner only", async () => {
    const g = await playedGame();
    const r = await gameReport(A.hostId, g.id);
    expect(r?.game).toMatchObject({ status: "finished", players: 2, answers: 3, questionCount: 3, finishReason: "host" });
    expect(r?.players.map((p) => [p.rank, p.name, p.correct, p.answered])).toEqual([
      [1, "=HYPERLINK(\"x\")", 2, 2],
      [2, "Олег, \"Шеф\"", 0, 1],
    ]);
    expect(r?.questions.map((q) => [q.idx, q.answered, q.correct])).toEqual([[0, 2, 1], [1, 1, 1], [2, 0, 0]]);
    expect(r?.questions[0]?.avgElapsedMs).toBe(3000);
    expect(await gameReport(B.hostId, g.id)).toBeNull();
  });

  it("CSV over HTTP: every answer, Excel-safe, owner only", async () => {
    const g = await playedGame();
    const ctx = () => ({ params: Promise.resolve({ id: String(g.id) }) });
    expect((await csvRoute(req(`/api/games/${g.id}/csv`), ctx())).status).toBe(401);
    expect((await csvRoute(req(`/api/games/${g.id}/csv`, { cookie: cookieFor(B) }), ctx())).status).toBe(403);
    const res = await csvRoute(req(`/api/games/${g.id}/csv`, { cookie: cookieFor(A) }), ctx());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain(`game-${g.id}-answers.csv`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM for Excel
    const text = new TextDecoder("utf-8").decode(bytes); // the decoder drops the BOM
    expect(text.startsWith("Учасник,")).toBe(true);
    const lines = text.trim().split("\r\n");
    expect(lines).toHaveLength(1 + 3);
    // formula injection neutralised, quotes and commas escaped
    expect(text).toContain(`"'=HYPERLINK(""x"")"`);
    expect(text).toContain(`"Олег, ""Шеф"""`);
    expect(lines[1]).toContain("Київ");
    expect(lines[3]).toContain("4; 2"); // multi answer as option texts
    expect(lines[1]).toContain(",118000"); // phone clock 2 min ahead (sent at +2 s): diagnostics only
  });

  it("CSV for a period: every answer of all MY games in it (historical too), nobody else's", async () => {
    const g = await playedGame();
    const today = new Date().toISOString().slice(0, 10);
    const get = (q: string, who: HostSession | null = A) => periodCsvRoute(req(`/api/games/csv${q}`, who ? { cookie: cookieFor(who) } : {}));
    expect((await get(`?from=${today}&to=${today}`, null)).status).toBe(401);
    expect((await get("?from=2026-13-01&to=2026-12-01")).status).toBe(400);
    expect((await get(`?from=${today}&to=2000-01-01`)).status).toBe(400);

    const res = await get(`?from=2000-01-01&to=${today}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain(`answers-2000-01-01-${today}.csv`);
    const lines = new TextDecoder("utf-8").decode(new Uint8Array(await res.arrayBuffer())).trim().split("\r\n");
    expect(lines[0]?.startsWith("Гра,Код,Вікторина,")).toBe(true);
    const gameIds = new Set(lines.slice(1).map((l) => Number(l.split(",")[0])));
    expect(lines.slice(1).filter((l) => l.startsWith(`${g.id},`))).toHaveLength(3);
    const owners = await c.query<{ host_id: number }>("SELECT DISTINCT host_id FROM games WHERE id = ANY($1::int[])", [[...gameIds]]);
    expect(owners.rows.map((r) => r.host_id)).toEqual([A.hostId]); // only my games, seeded history included

    // B sees none of A's answers; an empty period gives just the header
    const theirs = new TextDecoder().decode(new Uint8Array(await (await get(`?from=2000-01-01&to=${today}`, B)).arrayBuffer()));
    expect(theirs).not.toContain(`\r\n${g.id},`);
    const empty = new TextDecoder().decode(new Uint8Array(await (await get("?from=2000-01-01&to=2000-01-02")).arrayBuffer()));
    expect(empty.trim().split("\r\n")).toHaveLength(1);
  });

  it("CSV is produced batch by batch from a cursor on the separate export pool; stopping releases it", async () => {
    const g = await makeGame();
    const T = Date.now();
    const players = [];
    for (let i = 0; i < 7; i++) players.push(await join(g.code, `Гравець ${i}`));
    await hostGameState(A, g.id, T, C1);
    await step(g, "start", T);
    for (const [i, p] of players.entries()) {
      await playerState(p.token, T);
      await submitAnswer(p.token, { idx: 0, payload: { kind: "choice", indexes: [i % 4] }, requestId: `r${i}` }, { nowMs: T + 100 + i });
    }
    const it = answersCsv(g.id, 2)[Symbol.asyncIterator]();
    const header = await it.next();
    expect(header.value).toContain("Учасник");
    const first = await it.next();
    expect((first.value as string).trim().split("\r\n")).toHaveLength(2);
    // while streaming: an open read-only transaction on the export pool's own connection
    const during = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE 'quiz-export-%' AND state = 'idle in transaction'")).rows[0]?.n;
    expect(during).toBe(1);
    await it.return(undefined); // the client went away
    const after = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name LIKE 'quiz-export-%' AND state = 'idle in transaction'")).rows[0]?.n;
    expect(after).toBe(0);

    // full run in small batches gives all rows
    let rows = 0;
    let chunks = 0;
    for await (const part of answersCsv(g.id, 3)) {
      chunks++;
      rows += part.trim().split("\r\n").length;
    }
    expect(rows).toBe(1 + 7);
    expect(chunks).toBe(1 + 3); // header + ceil(7 / 3) batches
  });

  it("csvField escapes per RFC 4180 and blocks spreadsheet formulas", () => {
    expect(csvField("просто")).toBe("просто");
    expect(csvField('a"b')).toBe('"a""b"');
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField("рядок\nдругий")).toBe('"рядок\nдругий"');
    expect(csvField("=1+1")).toBe("'=1+1");
    expect(csvField("-5")).toBe("'-5");
    expect(csvField(-5)).toBe("-5");
    expect(csvField(null)).toBe("");
  });
});
