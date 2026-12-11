import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closePool } from "../src/lib/db";
import { DELIVERY_ALLOWANCE_MS, judgeTime, scoringStartMs } from "../src/lib/domain/engine";
import { createGameFromQuiz } from "../src/lib/domain/games";
import { hostGameState, hostStep, type HostStep } from "../src/lib/domain/host";
import { joinGame, playerState, submitAnswer } from "../src/lib/domain/play";
import type { QuestionDef } from "../src/lib/domain/questions";
import { gameReport, toReportQuestion } from "../src/lib/domain/report";
import { viewsIdle } from "../src/lib/domain/views";
import { screenState } from "../src/lib/domain/screen";
import { closeRedis } from "../src/lib/redis";
import type { HostSession } from "../src/lib/session";

const url = process.env.TEST_DATABASE_URL as string;
let c: Client;
let A: HostSession;
const CTL = "console-fair-1";

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  A = { hostId: (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 1")).rows[0]?.id as number, name: "A", sid: "fair" };
});
afterAll(async () => {
  await c.end();
  await closePool();
  await closeRedis();
});

const SINGLE: QuestionDef = { kind: "single", text: "Столиця?", options: ["Львів", "Київ", "Одеса"], correct: [1], timeLimitSec: 20, imageUrl: null };
const NUMBER: QuestionDef = { kind: "number", text: "Днів у тижні?", options: [], correct: { value: 7, tolerance: 0 }, timeLimitSec: 20, imageUrl: null };

async function makeGame(qs: QuestionDef[] = [SINGLE]): Promise<{ id: number; code: string }> {
  const quiz = (await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title) VALUES ($1, 'Чесність') RETURNING id", [A.hostId])).rows[0]?.id as number;
  for (const [i, q] of qs.entries()) {
    await c.query("INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
      quiz, i, q.kind, q.text, JSON.stringify(q.options), JSON.stringify(q.correct), q.timeLimitSec,
    ]);
  }
  const r = await createGameFromQuiz(A, quiz);
  if (!r.ok) throw new Error(r.reason);
  return { id: r.gameId, code: r.code };
}
async function join(code: string, name: string): Promise<string> {
  const r = await joinGame({ code, name, deviceId: randomUUID().replace(/-/g, "") }, { nowMs: Date.now(), ip: "10.7.7.7" });
  if (!r.ok) throw new Error(r.error);
  return r.token;
}
async function step(g: { id: number }, s: HostStep, at: number) {
  const r = await hostStep(A, g.id, s, at, CTL);
  if (!r.ok) throw new Error(`${s}: ${r.reason}`);
}
/** End the question: by the host, unless it already ended because everyone answered. */
async function endQuestion(g: { id: number }, at: number) {
  if ((await hostStep(A, g.id, "close", at, CTL)).ok) return;
  for (let i = 0; i < 100 && (await hostGameState(A, g.id, at, CTL))?.phase !== "reveal"; i++) await new Promise((r) => setTimeout(r, 50));
}
const choice = (i: number) => ({ kind: "choice" as const, indexes: [i] });
const answerRow = async (token: string) =>
  (await c.query<{ points: number; elapsed_ms: number; accept_note: string }>(
    "SELECT a.points, a.elapsed_ms, a.accept_note FROM answers a JOIN players p ON p.id = a.player_id WHERE p.token_hash = encode(sha256($1::bytea), 'hex')",
    [token],
  )).rows[0];

const pausedMsOf = async (token: string) =>
  (await c.query<{ paused_ms: number }>(
    "SELECT v.paused_ms FROM question_views v JOIN players p ON p.id = v.player_id WHERE p.token_hash = encode(sha256($1::bytea), 'hex')",
    [token],
  )).rows[0]?.paused_ms;

// =================================================================== speed points

describe("speed points cannot be bought by fetching the question late", () => {
  it("a participant who reads the question on the public screen and asks for it only before answering gains at most the delivery allowance", async () => {
    const g = await makeGame();
    const honest = await join(g.code, "Чесна");
    const cheater = await join(g.code, "Хитрун");
    const T = Date.now();
    await hostGameState(A, g.id, T, CTL);
    await step(g, "start", T);
    await playerState(honest, T + 300); // live phone: gets the question at once

    // the cheater keeps no live connection; reads the question on the big screen's public API ...
    const pub = await screenState(g.code, T + 1000);
    expect(pub?.question?.text).toBe("Столиця?");
    // ... thinks for 16 s, then fetches its own question and answers at once
    await playerState(cheater, T + 15_900);
    expect(await submitAnswer(cheater, { idx: 0, payload: choice(1), requestId: "c" }, { nowMs: T + 16_000 })).toEqual({ status: "accepted" });
    expect(await submitAnswer(honest, { idx: 0, payload: choice(1), requestId: "h" }, { nowMs: T + 16_000 })).toEqual({ status: "accepted" });

    const h = await answerRow(honest);
    const x = await answerRow(cheater);
    // before the fix: cheater 980 (timed from 15.9 s), honest ~600
    expect(x?.elapsed_ms).toBe(16_000 - DELIVERY_ALLOWANCE_MS);
    expect(h?.elapsed_ms).toBe(15_700);
    const maxGain = Math.ceil((500 * (DELIVERY_ALLOWANCE_MS - 300)) / 20_000);
    expect((x?.points ?? 0) - (h?.points ?? 0)).toBeLessThanOrEqual(maxGain);
    expect(x?.points).toBeLessThan(700);
  });

  it("the cap counts in game time: a participant who first sees the question after a pause is timed from start + allowance (shifted)", async () => {
    expect(scoringStartMs(10_000, 0)).toBe(DELIVERY_ALLOWANCE_MS);
    expect(scoringStartMs(400, 0)).toBe(400); // a prompt delivery keeps its own moment

    const g = await makeGame();
    const late = await join(g.code, "Пізня");
    const T = Date.now();
    await hostGameState(A, g.id, T, CTL);
    await step(g, "start", T);
    await step(g, "pause", T + 2000);
    await step(g, "resume", T + 12_000); // started_at shifts by 10 s
    await playerState(late, T + 13_000); // first sight 1 s after the (shifted) start + ... = game time 3 s
    await submitAnswer(late, { idx: 0, payload: choice(1), requestId: "l" }, { nowMs: T + 14_000 });
    // game-time start = T + 10 s; cap = +1.5 s; delivery at game time 3 s -> timed from 1.5 s; answer at 4 s
    expect((await answerRow(late))?.elapsed_ms).toBe(4000 - DELIVERY_ALLOWANCE_MS);
  });
});

// =================================================================== pause and the network grace

describe("pause does not break the +5 s network grace", () => {
  it("judgeTime works in wall time: a timer that ran through the pause and one restarted by a reload both pass", () => {
    // delivered at game time 0 (shifted by an 8 s pause), deadline 20 s, tap at 19.5 s game time, arrival 21.5 s
    const base = { receivedMs: 21_500, shownMs: 0, deadlineMs: 20_000, revealed: false };
    expect(judgeTime({ ...base, clientElapsedMs: 19_500 + 8000, pausedMs: 8000 })).toEqual({ accept: true, note: "grace" });
    // the bug: without knowing the pause the same honest claim looked impossible
    expect(judgeTime({ ...base, clientElapsedMs: 19_500 + 8000 })).toEqual({ accept: false, note: "implausible_elapsed" });
    // still strict: tapped after the deadline, or claiming more time than really passed
    expect(judgeTime({ ...base, clientElapsedMs: 20_500 + 8000, pausedMs: 8000 })).toEqual({ accept: false, note: "tapped_after_deadline" });
    expect(judgeTime({ ...base, clientElapsedMs: 30_000 + 8000, pausedMs: 8000 })).toEqual({ accept: false, note: "implausible_elapsed" });
    // a tab reloaded after the pause restarts its timer: a claim shorter than the pause is honest, not impossible
    expect(judgeTime({ ...base, clientElapsedMs: 5000, pausedMs: 8000 })).toEqual({ accept: true, note: "grace" });
    expect(judgeTime({ ...base, clientElapsedMs: -1, pausedMs: 8000 })).toEqual({ accept: false, note: "implausible_elapsed" });
  });

  it("regression: question seen before a pause, tab reloaded after it (the phone's timer restarts), tapped 0.5 s before the end -> accepted", async () => {
    const g = await makeGame();
    const p = await join(g.code, "Перезавантажила");
    const T = Date.now();
    await hostGameState(A, g.id, T, CTL);
    await step(g, "start", T);
    await playerState(p, T); // first delivery before the pause
    await viewsIdle(); // "shown at" is written in batches: it must be in the DB before the pause
    await step(g, "pause", T + 5000);
    await step(g, "resume", T + 13_000); // 8 s pause
    const deadline = T + 28_000; // 20 s + the 8 s pause
    const reload = deadline - 3000; // shortly before the end: the new tab's timer (2.5 s at the tap) < the pause (8 s)
    await playerState(p, reload); // the reloaded tab gets the question again: performance.now() starts from here
    const tap = deadline - 500;
    const r = await submitAnswer(p, { idx: 0, payload: choice(1), requestId: "reload", clientElapsedMs: tap - reload }, { nowMs: deadline + 1500 });
    expect(r).toEqual({ status: "accepted" });
    expect((await answerRow(p))?.accept_note).toBe("grace");
  });

  it("end to end: tapped 0.5 s before the end, arrived 1.5 s after it, with a pause in between -> accepted, like without a pause", async () => {
    for (const pauseMs of [0, 8000]) {
      const g = await makeGame();
      const p = await join(g.code, `Гравець ${pauseMs}`);
      const T = Date.now();
      await hostGameState(A, g.id, T, CTL);
      await step(g, "start", T);
      await playerState(p, T); // the phone shows the question at T (its monotonic clock starts here)
      await viewsIdle(); // otherwise the batched view lands after resume and the pause is never subtracted
      if (pauseMs) {
        await step(g, "pause", T + 5000);
        await step(g, "resume", T + 5000 + pauseMs);
      }
      const deadline = T + 20_000 + pauseMs; // wall clock
      const tap = deadline - 500;
      const r = await submitAnswer(p, { idx: 0, payload: choice(1), requestId: "r", clientElapsedMs: tap - T }, { nowMs: deadline + 1500 });
      expect(r, `pause ${pauseMs}`).toEqual({ status: "accepted" });
      expect((await answerRow(p))?.accept_note).toBe("grace");
      if (pauseMs) expect(await pausedMsOf(p)).toBe(pauseMs); // the pause really was recorded against this view
    }
  });
});

// =================================================================== report

describe("game report shows the distribution and every participant's answers", () => {
  it("per-option counts, per-value counts for numbers, and the answer / time / points of each participant", async () => {
    const g = await makeGame([SINGLE, NUMBER]);
    const tokens = [await join(g.code, "Аня"), await join(g.code, "Богдан"), await join(g.code, "Віра")];
    const T = Date.now();
    await hostGameState(A, g.id, T, CTL);
    await step(g, "start", T);
    for (const t of tokens) await playerState(t, T);
    await submitAnswer(tokens[0] as string, { idx: 0, payload: choice(1), requestId: "a0" }, { nowMs: T + 2000 });
    await submitAnswer(tokens[1] as string, { idx: 0, payload: choice(2), requestId: "b0" }, { nowMs: T + 3000 });

    // while question 1 runs: no key and no votes in the report
    let rep = await gameReport(A.hostId, g.id);
    expect(rep?.questions[0]).toMatchObject({ answered: 2, correctAnswer: null, distribution: null });

    await submitAnswer(tokens[2] as string, { idx: 0, payload: choice(1), requestId: "c0" }, { nowMs: T + 4000 });
    await endQuestion(g, T + 5000);
    await step(g, "next", T + 6000);
    for (const t of tokens) await playerState(t, T + 6000);
    await submitAnswer(tokens[0] as string, { idx: 1, payload: { kind: "number", value: 7 }, requestId: "a1" }, { nowMs: T + 8000 });
    await submitAnswer(tokens[1] as string, { idx: 1, payload: { kind: "number", value: 8 }, requestId: "b1" }, { nowMs: T + 8000 });
    await submitAnswer(tokens[2] as string, { idx: 1, payload: { kind: "number", value: 7 }, requestId: "c1" }, { nowMs: T + 9000 });
    await endQuestion(g, T + 10_000);
    await step(g, "next", T + 11_000); // last question -> finished

    rep = await gameReport(A.hostId, g.id);
    if (!rep) throw new Error("no report");
    const [q1, q2] = rep.questions;
    expect(q1?.correctAnswer).toEqual({ kind: "choice", indexes: [1] });
    expect(q1?.distribution?.map((d) => [d.count, d.correct])).toEqual([[0, false], [2, true], [1, false]]);
    expect(q2?.distribution?.map((d) => [d.answer, d.count, d.correct])).toEqual([
      [{ kind: "payload", payload: { kind: "number", value: 7 } }, 2, true],
      [{ kind: "payload", payload: { kind: "number", value: 8 } }, 1, false],
    ]);
    const bohdan = rep.players.find((p) => p.name === "Богдан");
    const cells = rep.answers.filter((a) => a.playerId === bohdan?.id).sort((a, b) => a.idx - b.idx);
    expect(cells.map((a) => [a.idx, a.payload, a.correct, a.points, a.elapsedMs])).toEqual([
      [0, choice(2), false, 0, 3000],
      [1, { kind: "number", value: 8 }, false, 0, 2000],
    ]);
    const anya = rep.answers.filter((a) => a.playerId === rep?.players.find((p) => p.name === "Аня")?.id);
    expect(anya.every((a) => a.correct && a.points > 500)).toBe(true);
    expect(rep.page).toEqual({ index: 0, size: 200, pages: 1 });
  });

  it("orderings are grouped as whole answers, most frequent first; distribution hidden until the question ended", () => {
    const row = { idx: 0, kind: "order" as const, text: "", timeLimitSec: 20, answered: 3, correct: 1, avgElapsedMs: 1, avgPoints: 1, options: ["a", "b", "c"], key: [0, 1, 2] };
    const groups = [
      { payload: choice(0), n: 0, correct: false },
      { payload: { kind: "choice" as const, indexes: [2, 1, 0] }, n: 2, correct: false },
      { payload: { kind: "choice" as const, indexes: [0, 1, 2] }, n: 1, correct: true },
    ].filter((x) => x.n > 0);
    expect(toReportQuestion({ ...row, ended: true }, groups).distribution?.map((d) => d.count)).toEqual([2, 1]);
    expect(toReportQuestion({ ...row, ended: false }, groups)).toMatchObject({ correctAnswer: null, distribution: null });
  });
});
