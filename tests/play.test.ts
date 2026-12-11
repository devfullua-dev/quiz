import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as answerRoute } from "../src/app/api/play/answer/route";
import { POST as joinRoute } from "../src/app/api/play/join/route";
import { GET as stateRoute } from "../src/app/api/play/state/route";
import { POST as gamesRoute } from "../src/app/api/games/route";
import { GET as hostStateRoute } from "../src/app/api/host/games/[id]/route";
import { POST as stepRoute } from "../src/app/api/host/games/[id]/step/route";
import { closePool } from "../src/lib/db";
import { ANSWER_GRACE_MS, ANSWER_SETTLE_MS, cleanName, effectivePhase, judgeTime, nameKey, parsePayload, questionDue } from "../src/lib/domain/engine";
import { createGameFromQuiz, displayOrder } from "../src/lib/domain/games";
import { hostGameState, kickPlayer, nextStep, setJoinOpen, startGame } from "../src/lib/domain/host";
import { joinGame, JOIN_FAIL_LIMIT, playerState, submitAnswer } from "../src/lib/domain/play";
import { evaluate, type QuestionDef } from "../src/lib/domain/questions";
import { placeIn } from "../src/lib/domain/standings";
import { allAnsweredChecksIdle } from "../src/lib/domain/timers";
import { closeRedis } from "../src/lib/redis";
import type { HostSession } from "../src/lib/session";
import type { PlayerView } from "../src/sim/contract";
import { cookieFor, req } from "./helpers/route-api";

const url = process.env.TEST_DATABASE_URL as string;
const CTL = "console-test";
let c: Client;
let A: HostSession;
let B: HostSession;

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
  { kind: "single", text: "Столиця України?", options: ["Львів", "Київ", "Одеса"], correct: [1], timeLimitSec: 20, imageUrl: null },
  { kind: "number", text: "Скільки?", options: [], correct: { value: 100, tolerance: 10 }, timeLimitSec: 20, imageUrl: null },
  { kind: "order", text: "Від меншого", options: ["один", "два", "три", "чотири"], correct: [0, 1, 2, 3], timeLimitSec: 20, imageUrl: null },
  { kind: "multi", text: "Парні?", options: ["2", "3", "4", "5"], correct: [0, 2], timeLimitSec: 20, imageUrl: null },
];

async function makeQuiz(owner: HostSession, questions = QUESTIONS): Promise<number> {
  const quiz = (await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title, topic) VALUES ($1, 'Гра для тесту', 'Тест') RETURNING id", [owner.hostId])).rows[0]?.id as number;
  for (const [i, q] of questions.entries()) {
    await c.query("INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
      quiz, i, q.kind, q.text, JSON.stringify(q.options), JSON.stringify(q.correct), q.timeLimitSec,
    ]);
  }
  return quiz;
}

async function makeGame(owner: HostSession = A, questions = QUESTIONS): Promise<{ id: number; code: string }> {
  const r = await createGameFromQuiz(owner, await makeQuiz(owner, questions));
  if (!r.ok) throw new Error(`game: ${r.reason}`);
  return { id: r.gameId, code: r.code };
}

const dev = () => randomUUID().replace(/-/g, "");
const ip = () => `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

async function join(code: string, name: string, deviceId = dev(), at = Date.now()) {
  const r = await joinGame({ code, name, deviceId }, { nowMs: at, ip: ip() });
  if (!r.ok) throw new Error(`join ${name}: ${r.error}`);
  return { ...r, deviceId };
}

/** Answer key of the snapshot (order questions are shuffled for display). */
async function keyOf(gameId: number, idx: number): Promise<Pick<QuestionDef, "kind" | "options" | "correct">> {
  const r = (await c.query("SELECT kind, options, correct FROM game_questions WHERE game_id = $1 AND idx = $2", [gameId, idx])).rows[0];
  return r as Pick<QuestionDef, "kind" | "options" | "correct">;
}

function correctPayload(k: Pick<QuestionDef, "kind" | "correct">) {
  return Array.isArray(k.correct) ? { kind: "choice" as const, indexes: k.correct } : { kind: "number" as const, value: k.correct.value };
}

async function state(token: string, at: number): Promise<PlayerView> {
  const v = await playerState(token, at);
  if (!v) throw new Error("no state");
  return v;
}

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

// =================================================================== pure rules

describe("time trust boundary (pure)", () => {
  const shownMs = 1_000_000;
  const deadlineMs = shownMs + 20_000;
  it("accepts anything that arrives by the deadline, whatever the phone says", () => {
    expect(judgeTime({ receivedMs: deadlineMs, shownMs, deadlineMs, clientElapsedMs: null, revealed: false })).toEqual({ accept: true, note: "in_time" });
  });
  it("accepts an answer arriving within 5 s after the deadline only if it was tapped in time", () => {
    const received = deadlineMs + 4_000;
    expect(judgeTime({ receivedMs: received, shownMs, deadlineMs, clientElapsedMs: 19_000, revealed: false }).accept).toBe(true);
    expect(judgeTime({ receivedMs: received, shownMs, deadlineMs, clientElapsedMs: 21_000, revealed: false })).toEqual({ accept: false, note: "tapped_after_deadline" });
    expect(judgeTime({ receivedMs: received, shownMs, deadlineMs, clientElapsedMs: null, revealed: false })).toEqual({ accept: false, note: "no_elapsed_claim" });
  });
  it("rejects claims that are physically impossible", () => {
    // claims more thinking time than has passed since the server delivered the question
    expect(judgeTime({ receivedMs: deadlineMs + 1_000, shownMs, deadlineMs, clientElapsedMs: 30_000, revealed: false }).note).toBe("implausible_elapsed");
    expect(judgeTime({ receivedMs: deadlineMs + 1_000, shownMs, deadlineMs, clientElapsedMs: -5, revealed: false }).note).toBe("implausible_elapsed");
  });
  it("never accepts later than deadline + 5 s, even if the phone claims a quick tap", () => {
    expect(judgeTime({ receivedMs: deadlineMs + ANSWER_GRACE_MS + 1, shownMs, deadlineMs, clientElapsedMs: 100, revealed: false })).toEqual({ accept: false, note: "after_grace" });
  });
  it("rejects after the answers were revealed", () => {
    expect(judgeTime({ receivedMs: shownMs + 1, shownMs, deadlineMs, clientElapsedMs: 1, revealed: true }).accept).toBe(false);
  });
  it("results only once the end is written; the end is due when all answered or after grace + settle", () => {
    const g = { status: "question" as const, deadlineMs, answered: 1, activePlayers: 2 };
    expect(effectivePhase(g, deadlineMs)).toBe("question");
    expect(effectivePhase(g, deadlineMs + 1)).toBe("closing");
    // never "reveal" from the clock or the counter alone: only status 'reveal' (written once) shows results
    expect(effectivePhase(g, deadlineMs + 99_999)).toBe("closing");
    expect(effectivePhase({ ...g, answered: 2 }, shownMs)).toBe("question");
    expect(effectivePhase({ ...g, status: "reveal" }, shownMs)).toBe("reveal");
    expect(effectivePhase({ ...g, status: "lobby" }, deadlineMs + 99_999)).toBe("lobby");

    expect(questionDue(g, deadlineMs + ANSWER_GRACE_MS)).toBe(false);
    expect(questionDue(g, deadlineMs + ANSWER_GRACE_MS + ANSWER_SETTLE_MS)).toBe(false);
    expect(questionDue(g, deadlineMs + ANSWER_GRACE_MS + ANSWER_SETTLE_MS + 1)).toBe(true);
    expect(questionDue({ ...g, answered: 2 }, shownMs)).toBe(true);
    expect(questionDue({ ...g, answered: 0, activePlayers: 0 }, shownMs)).toBe(false);
    expect(questionDue({ ...g, status: "reveal" }, deadlineMs + 99_999)).toBe(false);
  });
});

describe("names and payloads (pure)", () => {
  it("normalises names: whitespace, invisible characters, case-insensitive key", () => {
    expect(cleanName("  Оля   Петренко ")).toBe("Оля Петренко");
    expect(cleanName("О​ля")).toBe("Оля");
    expect(cleanName("   ")).toBeNull();
    expect(cleanName("x".repeat(33))).toBeNull();
    expect(nameKey(cleanName(" ОЛЯ") as string)).toBe(nameKey("оля"));
  });
  it("accepts only well-formed answers for the question kind", () => {
    expect(parsePayload("single", 3, { kind: "choice", indexes: [1] })).toEqual({ kind: "choice", indexes: [1] });
    expect(parsePayload("single", 3, { kind: "choice", indexes: [0, 1] })).toBeNull();
    expect(parsePayload("single", 3, { kind: "choice", indexes: [3] })).toBeNull();
    expect(parsePayload("multi", 4, { kind: "choice", indexes: [0, 0] })).toBeNull();
    expect(parsePayload("order", 4, { kind: "choice", indexes: [3, 2, 1] })).toBeNull();
    expect(parsePayload("number", 0, { kind: "number", value: Infinity })).toBeNull();
    expect(parsePayload("number", 0, { kind: "number", value: "7" })).toBeNull();
    expect(parsePayload("number", 0, "7")).toBeNull();
  });
  it("order questions are never shown in the correct order, and the key follows the shuffle", () => {
    for (let i = 0; i < 50; i++) {
      const shown = displayOrder("order", ["a", "b", "c"], [0, 1, 2]);
      expect((shown.correct as number[]).some((d, i) => d !== i)).toBe(true); // shown order != correct order
      const answer = (shown.correct as number[]).map((d) => shown.options[d]);
      expect(answer).toEqual(["a", "b", "c"]);
      expect(evaluate({ kind: "order", options: shown.options, correct: shown.correct }, { kind: "choice", indexes: shown.correct as number[] }).correct).toBe(true);
    }
  });
});

// =================================================================== joining

describe("joining by code and name", () => {
  it("joins over HTTP with only a code and a name; unknown code -> 404", async () => {
    const g = await makeGame();
    const ok = await joinRoute(req("/api/play/join", { method: "POST", body: JSON.stringify({ code: g.code, name: "Аня", deviceId: dev() }), headers: { "x-forwarded-for": ip() } }));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { token: string; name: string };
    expect(body.name).toBe("Аня");
    const st = await stateRoute(req("/api/play/state", { headers: { authorization: `Bearer ${body.token}` } }));
    expect(((await st.json()) as PlayerView).phase).toBe("lobby");

    const bad = await joinRoute(req("/api/play/join", { method: "POST", body: JSON.stringify({ code: "000000", name: "Аня", deviceId: dev() }), headers: { "x-forwarded-for": ip() } }));
    expect([404, 429]).toContain(bad.status);
    expect((await stateRoute(req("/api/play/state", { headers: { authorization: "Bearer " + "x".repeat(40) } }))).status).toBe(401);
  });

  it("of many simultaneous joins with the same name (any case/spacing) exactly one wins", async () => {
    const g = await makeGame();
    const variants = ["Оля", " оля", "ОЛЯ ", "Оля", "оЛя", "Оля", "оля", "ОЛЯ", "Оля", "оля"];
    const results = await Promise.all(variants.map((n) => joinGame({ code: g.code, name: n, deviceId: dev() }, { nowMs: Date.now(), ip: ip() })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.error === "name_taken")).toHaveLength(variants.length - 1);
    expect((await c.query("SELECT count(*)::int AS n FROM players WHERE game_id = $1", [g.id])).rows[0]?.n).toBe(1);
  });

  it("the same phone coming back is the same participant (closed tab, cleared page)", async () => {
    const g = await makeGame();
    const first = await join(g.code, "Петро");
    const again = await join(g.code, "Петро", first.deviceId);
    expect(again.playerId).toBe(first.playerId);
    const other = await join(g.code, "Інше ім'я", first.deviceId);
    expect(other.playerId).toBe(first.playerId);
    expect(other.name).toBe("Петро");
    // even simultaneous re-joins from two tabs of one phone give one participant
    const both = await Promise.all([1, 2, 3].map(() => joinGame({ code: g.code, name: "Петро", deviceId: first.deviceId }, { nowMs: Date.now(), ip: ip() })));
    expect(new Set(both.map((r) => (r.ok ? r.playerId : -1)))).toEqual(new Set([first.playerId]));
  });

  it("closed joining refuses new participants but lets the same phone back in", async () => {
    const g = await makeGame();
    const p = await join(g.code, "Ліна");
    await hostGameState(A, g.id, Date.now(), CTL); // the console takes the controller lease
    expect((await setJoinOpen(A, g.id, false, Date.now(), CTL)).ok).toBe(true);
    expect(await joinGame({ code: g.code, name: "Новий", deviceId: dev() }, { nowMs: Date.now(), ip: ip() })).toMatchObject({ ok: false, error: "closed" });
    expect((await join(g.code, "Ліна", p.deviceId)).playerId).toBe(p.playerId);
    expect((await setJoinOpen(B, g.id, true, Date.now(), CTL)).ok).toBe(false); // not their game
  });

  it("a removed participant sees it on the phone and cannot return from that device", async () => {
    const g = await makeGame();
    const p = await join(g.code, "Хуліган");
    await hostGameState(A, g.id, Date.now(), CTL);
    expect((await kickPlayer(B, g.id, p.playerId, Date.now(), CTL)).ok).toBe(false);
    expect((await kickPlayer(A, g.id, p.playerId, Date.now(), CTL)).ok).toBe(true);
    expect((await state(p.token, Date.now())).phase).toBe("kicked");
    expect(await joinGame({ code: g.code, name: "Хуліган", deviceId: p.deviceId }, { nowMs: Date.now(), ip: ip() })).toMatchObject({ ok: false, error: "banned" });
    expect(await joinGame({ code: g.code, name: "Тихий", deviceId: p.deviceId }, { nowMs: Date.now(), ip: ip() })).toMatchObject({ ok: false, error: "banned" });
    const r = await submitAnswer(p.token, { idx: 0, payload: { kind: "choice", indexes: [0] }, requestId: "r1" }, { nowMs: Date.now() });
    expect(r?.status).toBe("rejected");
  });

  it("guessing codes is throttled per address and per phone; other users are not affected", async () => {
    const g = await makeGame();
    const attacker = ip();
    const phone = dev();
    for (let i = 0; i < JOIN_FAIL_LIMIT; i++) {
      const code = String(100000 + Math.floor(Math.random() * 899999));
      const r = await joinGame({ code: code === g.code ? "000001" : code, name: "Бот", deviceId: phone }, { nowMs: Date.now(), ip: attacker });
      expect(r.ok).toBe(false);
    }
    // even the right code is refused now, from that address...
    expect(await joinGame({ code: g.code, name: "Бот", deviceId: dev() }, { nowMs: Date.now(), ip: attacker })).toMatchObject({ ok: false, error: "rate_limited" });
    // ...and from that phone on another network
    expect(await joinGame({ code: g.code, name: "Бот", deviceId: phone }, { nowMs: Date.now(), ip: ip() })).toMatchObject({ ok: false, error: "rate_limited" });
    // a normal participant is fine
    expect((await joinGame({ code: g.code, name: "Чесний", deviceId: dev() }, { nowMs: Date.now(), ip: ip() })).ok).toBe(true);
    // HTTP status
    const res = await joinRoute(req("/api/play/join", { method: "POST", body: JSON.stringify({ code: g.code, name: "Бот", deviceId: dev() }), headers: { "x-forwarded-for": attacker } }));
    expect(res.status).toBe(429);
  });
});

// =================================================================== answering and scoring

describe("answers and points", () => {
  it("results appear only once the end is written; an answer that arrived in time but landed late is in the table", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Рання");
    const b = await join(g.code, "Пізня");
    const T = Date.now();
    await startGame(A, g.id, T);
    await state(a.token, T);
    await state(b.token, T);
    const k = await keyOf(g.id, 0);
    const deadline = T + 20_000;
    await submitAnswer(a.token, { idx: 0, payload: correctPayload(k), requestId: "a" }, { nowMs: T + 1000 });
    // past deadline + grace, but the end is not written yet: time is up, no key, no table
    const closing = await state(a.token, deadline + ANSWER_GRACE_MS + 500);
    expect(closing).toMatchObject({ phase: "question", remainingMs: 0, result: null });
    // Пізня tapped at 19 s; her answer arrived 4 s after the deadline and is stored only now
    expect(await submitAnswer(b.token, { idx: 0, payload: correctPayload(k), requestId: "b", clientElapsedMs: 19_000 }, { nowMs: deadline + 4000 })).toEqual({ status: "accepted" });
    // after grace + settle the first read writes the end, and the table it shows includes her answer
    const ra = await state(a.token, deadline + ANSWER_GRACE_MS + ANSWER_SETTLE_MS + 1);
    const rb = await state(b.token, deadline + ANSWER_GRACE_MS + ANSWER_SETTLE_MS + 2);
    expect(ra.phase).toBe("reveal");
    expect(rb.result).toMatchObject({ correct: true, rank: 2, players: 2 });
    expect(ra.result).toMatchObject({ rank: 1, gapToNext: null });
    expect(rb.result?.gapToNext).toBe(ra.score - rb.score);
    const ended = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM game_questions WHERE game_id = $1 AND ended_at IS NOT NULL", [g.id]);
    expect(ended.rows[0]?.n).toBe("1"); // written once
  });

  it("place and gap: ties share a place, the gap is to the next higher score", () => {
    const scores = [1800, 1200, 1200, 900, 0];
    expect(placeIn(scores, 1800)).toEqual({ rank: 1, gap: null, players: 5 });
    expect(placeIn(scores, 1200)).toEqual({ rank: 2, gap: 600, players: 5 });
    expect(placeIn(scores, 900)).toEqual({ rank: 4, gap: 300, players: 5 });
    expect(placeIn(scores, 0)).toEqual({ rank: 5, gap: 900, players: 5 });
    expect(placeIn([], 0)).toEqual({ rank: 1, gap: null, players: 0 });
  });

  it("no answer keys reach the phone while a question runs; the result comes after", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Аня");
    const b = await join(g.code, "Богдан");
    const T = Date.now();
    expect((await startGame(A, g.id, T)).ok).toBe(true);
    const running = await state(a.token, T + 100);
    expect(running.phase).toBe("question");
    expect(running.question?.text).toBe("Столиця України?");
    expect(allKeys(running).has("correct")).toBe(false);
    expect(allKeys(running).has("correctAnswer")).toBe(false);
    expect(running.result).toBeNull();

    const k = await keyOf(g.id, 0);
    expect((await submitAnswer(a.token, { idx: 0, payload: correctPayload(k), requestId: "a0", clientElapsedMs: 900 }, { nowMs: T + 1100 }))?.status).toBe("accepted");
    // own score does not reveal correctness until the question ends
    const mid = await state(a.token, T + 1200);
    expect(mid.answered).toBe(true);
    expect(mid.score).toBe(0);
    expect(mid.result).toBeNull();

    expect((await submitAnswer(b.token, { idx: 0, payload: { kind: "choice", indexes: [0] }, requestId: "b0" }, { nowMs: T + 2000 }))?.status).toBe("accepted");
    await allAnsweredChecksIdle(); // the end is written right after the last answer (in the background)
    // everyone answered -> the question ends early, results appear
    const ra = await state(a.token, T + 2100);
    const rb = await state(b.token, T + 2100);
    expect(ra.phase).toBe("reveal");
    expect(ra.result).toMatchObject({ correct: true, rank: 1, players: 2, gapToNext: null, correctAnswer: { kind: "choice", indexes: [1] } });
    expect(rb.result).toMatchObject({ correct: false, points: 0, rank: 2, players: 2 });
    expect(rb.result?.gapToNext).toBe(ra.score);
  });

  it("points come from the time the SERVER measured since this participant first saw the question (at most 1.5 s after the start)", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Швидка");
    const b = await join(g.code, "Повільний");
    const c2 = await join(g.code, "Сонько");
    const T = Date.now();
    await startGame(A, g.id, T);
    await state(a.token, T + 1000); // A sees the question 1 s after start
    await state(b.token, T + 1000);
    await state(c2.token, T + 8000); // C's phone only got it after 8 s (poor network)
    const k = await keyOf(g.id, 0);
    // A answers 2 s after seeing it (speed 0.9), B after 10 s (0.5), C 2 s after HIS delivery — but his
    // delivery counts as no later than start + 1.5 s: a late fetch is indistinguishable from reading the
    // question on the public big screen first (DELIVERY_ALLOWANCE_MS), so C is timed 8.5 s.
    // The phones' wall clocks are off by +5 min / -5 min: it must change nothing.
    await submitAnswer(a.token, { idx: 0, payload: correctPayload(k), requestId: "a", clientTs: T + 300_000 }, { nowMs: T + 3000 });
    await submitAnswer(b.token, { idx: 0, payload: correctPayload(k), requestId: "b", clientTs: T - 300_000 }, { nowMs: T + 11_000 });
    await submitAnswer(c2.token, { idx: 0, payload: correctPayload(k), requestId: "c" }, { nowMs: T + 10_000 });
    const rows = (await c.query<{ name: string; points: number; elapsed_ms: number; client_ts: string }>(
      "SELECT p.name, a.points, a.elapsed_ms, a.client_ts FROM answers a JOIN players p ON p.id = a.player_id WHERE a.game_id = $1 ORDER BY p.id", [g.id],
    )).rows;
    expect(rows.map((r) => [r.name, r.elapsed_ms, r.points])).toEqual([
      ["Швидка", 2000, 950],
      ["Повільний", 10_000, 750],
      ["Сонько", 8500, 788],
    ]);
    expect(Number(rows[0]?.client_ts)).toBe(T + 300_000); // stored only for diagnostics
  });

  it("streak bonus, number closeness and a wrong answer resetting the streak", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Серія");
    const other = await join(g.code, "Спостерігач");
    let T = Date.now();
    const play = async (idx: number, payload: unknown) => {
      if (idx === 0) await startGame(A, g.id, T);
      else expect((await nextStep(A, g.id, T)).ok).toBe(true);
      await state(a.token, T);
      const r = await submitAnswer(a.token, { idx, payload, requestId: `s${idx}` }, { nowMs: T }); // instant answer: speed 1
      const wrong = [{ kind: "choice", indexes: [0] }, { kind: "number", value: 0 }, { kind: "choice", indexes: [3, 2, 1, 0] }, { kind: "choice", indexes: [1] }][idx];
      expect((await submitAnswer(other.token, { idx, payload: wrong, requestId: `o${idx}` }, { nowMs: T }))?.status).toBe("accepted");
      T += 1000;
      return r;
    };
    await play(0, correctPayload(await keyOf(g.id, 0))); // 1000
    await play(1, { kind: "number", value: 105 }); // closeness 1 - 5/11 -> 500 + 500*0.545 = 773, streak 2 -> +50
    await play(2, { kind: "choice", indexes: (await keyOf(g.id, 2)).correct as number[] }); // 1000 + 100
    await play(3, { kind: "choice", indexes: [1] }); // wrong -> 0, streak reset
    const pts = (await c.query<{ idx: number; points: number; streak: number }>("SELECT idx, points, streak FROM answers WHERE player_id = $1 ORDER BY idx", [a.playerId])).rows;
    expect(pts).toEqual([
      { idx: 0, points: 1000, streak: 1 },
      { idx: 1, points: 773 + 50, streak: 2 },
      { idx: 2, points: 1000 + 100, streak: 3 },
      { idx: 3, points: 0, streak: 0 },
    ]);
    expect((await state(a.token, T)).score).toBe(1000 + 823 + 1100);
  });

  it("one answer per question: a double tap, several tabs and retries store exactly one", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Подвійний");
    await join(g.code, "Інший");
    const T = Date.now();
    await startGame(A, g.id, T);
    await state(a.token, T);
    const k = await keyOf(g.id, 0);
    const tabs = await Promise.all(
      Array.from({ length: 6 }, (_, i) => submitAnswer(a.token, { idx: 0, payload: i % 2 ? correctPayload(k) : { kind: "choice", indexes: [0] }, requestId: `tab-${i}` }, { nowMs: T + 1000 })),
    );
    expect(tabs.filter((r) => r?.status === "accepted")).toHaveLength(1);
    expect(tabs.filter((r) => r?.status === "duplicate")).toHaveLength(5);
    const winner = tabs.findIndex((r) => r?.status === "accepted");
    // the phone retries the winning request after a lost response: still "accepted", still one row
    expect((await submitAnswer(a.token, { idx: 0, payload: correctPayload(k), requestId: `tab-${winner}` }, { nowMs: T + 30_000 }))?.status).toBe("accepted");
    const n = (await c.query<{ n: number; score: number }>("SELECT count(*)::int AS n, max(p.score) AS score FROM answers a JOIN players p ON p.id = a.player_id WHERE a.player_id = $1", [a.playerId])).rows[0];
    expect(n?.n).toBe(1);
    const stored = (await c.query<{ points: number }>("SELECT points FROM answers WHERE player_id = $1", [a.playerId])).rows[0];
    expect(n?.score).toBe(stored?.points);
  });

  it("over HTTP: arrival time is taken by the server; a concurrent double submit gives one answer", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Http");
    await join(g.code, "Друга");
    await startGame(A, g.id, Date.now());
    const auth = { authorization: `Bearer ${a.token}` };
    await stateRoute(req("/api/play/state", { headers: auth }));
    const body = (rid: string) => JSON.stringify({ idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: rid, clientTs: 1 });
    const [r1, r2] = await Promise.all([answerRoute(req("/api/play/answer", { method: "POST", headers: auth, body: body("x1") })), answerRoute(req("/api/play/answer", { method: "POST", headers: auth, body: body("x2") }))]);
    const statuses = [((await r1.json()) as { status: string }).status, ((await r2.json()) as { status: string }).status].sort();
    expect(statuses).toEqual(["accepted", "duplicate"]);
    const bad = await answerRoute(req("/api/play/answer", { method: "POST", headers: auth, body: JSON.stringify({ idx: 0, payload: { kind: "choice", indexes: [9] }, requestId: "x3" }) }));
    expect(((await bad.json()) as { status: string }).status).toBe("duplicate");
    expect((await answerRoute(req("/api/play/answer", { method: "POST", body: body("x4") }))).status).toBe(401);
  });

  it("late answers: +5 s for an answer tapped in time, nothing after that, wrong question index rejected", async () => {
    const g = await makeGame();
    const ps = await Promise.all(["Л1", "Л2", "Л3", "Л4", "Л5"].map((n) => join(g.code, n)));
    const [p1, p2, p3, p4, p5] = ps as [typeof ps[0], typeof ps[0], typeof ps[0], typeof ps[0], typeof ps[0]];
    const T = Date.now();
    await startGame(A, g.id, T);
    for (const p of ps) await state(p.token, T);
    const k = correctPayload(await keyOf(g.id, 0));
    const deadline = T + 20_000;
    // tapped at 19.5 s, arrived 3 s after the deadline (slow network): accepted, low but non-zero points
    const r1 = await submitAnswer(p1.token, { idx: 0, payload: k, requestId: "1", clientElapsedMs: 19_500 }, { nowMs: deadline + 3000 });
    expect(r1?.status).toBe("accepted");
    // tapped after the deadline (phone timer at 21 s): rejected
    expect(await submitAnswer(p2.token, { idx: 0, payload: k, requestId: "2", clientElapsedMs: 21_000 }, { nowMs: deadline + 1500 })).toEqual({ status: "rejected", reason: "too_late" });
    // arrived 5.5 s after the deadline: rejected even with a perfect claim (lagging clock can't help)
    expect(await submitAnswer(p3.token, { idx: 0, payload: k, requestId: "3", clientElapsedMs: 1000 }, { nowMs: deadline + 5500 })).toEqual({ status: "rejected", reason: "too_late" });
    // wrong question index
    expect((await submitAnswer(p4.token, { idx: 1, payload: { kind: "number", value: 100 }, requestId: "4" }, { nowMs: T + 100 }))?.status).toBe("rejected");
    // garbage payload
    expect(await submitAnswer(p5.token, { idx: 0, payload: { kind: "choice", indexes: [1, 2] }, requestId: "5" }, { nowMs: T + 100 })).toEqual({ status: "rejected", reason: "invalid" });
    const row = (await c.query<{ points: number; accept_note: string; elapsed_ms: number }>("SELECT points, accept_note, elapsed_ms FROM answers WHERE player_id = $1", [p1.playerId])).rows[0];
    expect(row).toEqual({ points: 500, accept_note: "grace", elapsed_ms: 23_000 });
    expect((await c.query("SELECT count(*)::int AS n FROM answers WHERE game_id = $1", [g.id])).rows[0]?.n).toBe(1);
  });

  it("a phone that lost the connection resumes: same score, answer already counted, current question", async () => {
    const g = await makeGame();
    const a = await join(g.code, "Обрив");
    await join(g.code, "Стабільний");
    const T = Date.now();
    await startGame(A, g.id, T);
    await state(a.token, T);
    await submitAnswer(a.token, { idx: 0, payload: correctPayload(await keyOf(g.id, 0)), requestId: "r" }, { nowMs: T + 500 });
    // the tab is closed; later the same phone joins again (new token) and sees its answer
    const back = await join(g.code, "Обрив", a.deviceId, T + 5000);
    expect(back.playerId).toBe(a.playerId);
    const v = await state(back.token, T + 5000);
    expect(v).toMatchObject({ phase: "question", answered: true });
    expect(await playerState(a.token, T + 5000)).toBeNull(); // the old token is retired
    const after = await state(back.token, T + 28_000);
    expect(after.phase).toBe("reveal");
    expect(after.result?.correct).toBe(true);
    expect(after.score).toBeGreaterThan(900);
  });
});

// =================================================================== host steps

describe("host steps (lobby and basic flow)", () => {
  it("only allowed steps in the allowed phase; double clicks apply once", async () => {
    const g = await makeGame();
    expect((await startGame(A, g.id, Date.now())).ok).toBe(true); // empty lobby is the console's concern; the server allows it
    const g2 = await makeGame();
    await join(g2.code, "Учасник");
    const T = Date.now();
    const [s1, s2] = await Promise.all([startGame(A, g2.id, T), startGame(A, g2.id, T)]);
    expect([s1.ok, s2.ok].sort()).toEqual([false, true]);
    expect((await nextStep(A, g2.id, T + 1000)).ok).toBe(false); // question still running
    expect((await startGame(B, g2.id, T)).ok).toBe(false); // someone else's game
    const view = await hostGameState(A, g2.id, T + 28_000);
    expect(view?.phase).toBe("reveal");
    expect(view?.correctAnswer).toEqual({ kind: "choice", indexes: [1] });
    expect(await hostGameState(B, g2.id, T)).toBeNull();
    // walk to the end
    let now = T + 28_000;
    for (let i = 1; i < QUESTIONS.length; i++) {
      expect((await nextStep(A, g2.id, now)).ok).toBe(true);
      now += 28_000;
    }
    expect((await nextStep(A, g2.id, now)).ok).toBe(true); // finish
    const end = await hostGameState(A, g2.id, now);
    expect(end?.phase).toBe("finished");
    expect((await nextStep(A, g2.id, now)).ok).toBe(false);
    // a finished game's code no longer admits anyone
    expect(await joinGame({ code: g2.code, name: "Пізній", deviceId: dev() }, { nowMs: now, ip: ip() })).toMatchObject({ ok: false, error: "not_found" });
  });

  it("host API: the owner sees the state, others get 403; starting a game from a form redirects to the console", async () => {
    const g = await makeGame();
    const ctx = { params: Promise.resolve({ id: String(g.id) }) };
    expect((await hostStateRoute(req(`/api/host/games/${g.id}`, { cookie: cookieFor(A) }), ctx)).status).toBe(200);
    expect((await hostStateRoute(req(`/api/host/games/${g.id}`, { cookie: cookieFor(B) }), { params: Promise.resolve({ id: String(g.id) }) })).status).toBe(403);
    const start = (cookie?: string) =>
      stepRoute(req(`/api/host/games/${g.id}/step`, { method: "POST", cookie, body: JSON.stringify({ step: "start" }), headers: { "x-controller-id": "console-b-1" } }), { params: Promise.resolve({ id: String(g.id) }) });
    expect((await start(cookieFor(B))).status).toBe(404);
    expect((await start()).status).toBe(401);

    const quiz = await makeQuiz(A);
    const form = new FormData();
    form.set("quizId", String(quiz));
    const res = await gamesRoute(req("/api/games", { method: "POST", cookie: cookieFor(A), body: form }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/^\/host\/\d+$/);
    const foreign = new FormData();
    foreign.set("quizId", String(quiz));
    expect((await gamesRoute(req("/api/games", { method: "POST", cookie: cookieFor(B), body: foreign }))).status).toBe(404);
  });
});
