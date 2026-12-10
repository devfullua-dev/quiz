import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as answerRoute } from "../src/app/api/play/answer/route";
import { POST as joinRoute } from "../src/app/api/play/join/route";
import { GET as stateRoute } from "../src/app/api/play/state/route";
import { closePool } from "../src/lib/db";
import { createGameFromQuiz } from "../src/lib/domain/games";
import { hostGameState, nextStep, startGame } from "../src/lib/domain/host";
import type { QuestionDef } from "../src/lib/domain/questions";
import { closeRedis } from "../src/lib/redis";
import type { HostSession } from "../src/lib/session";
import { PLAY_ROUTES } from "../src/sim/contract";
import { HttpTransport } from "../src/sim/http-transport";
import { runSimulation } from "../src/sim/run";

/**
 * The bot simulator (fast / average / slow / flaky: disconnects, tab closes, double taps, late
 * answers, clock skew ±5 min) plays a whole game against the REAL participant API: the same route
 * handlers /play uses, the real database and rules. Only the socket is skipped (in-process fetch).
 */
const url = process.env.TEST_DATABASE_URL as string;
let c: Client;
let host: HostSession;

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  host = { hostId: (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 1")).rows[0]?.id as number, name: "H", sid: "bots" };
});
afterAll(async () => {
  await c.end();
  await closePool();
  await closeRedis();
});

const QUESTIONS: QuestionDef[] = [
  { kind: "single", text: "2 + 2?", options: ["3", "4", "5", "22"], correct: [1], timeLimitSec: 5, imageUrl: null },
  { kind: "order", text: "За зростанням", options: ["1", "10", "100"], correct: [0, 1, 2], timeLimitSec: 5, imageUrl: null },
  { kind: "number", text: "Градусів у прямому куті?", options: [], correct: { value: 90, tolerance: 5 }, timeLimitSec: 5, imageUrl: null },
];

/** fetch() that dispatches to the route handlers in-process (all bots from one address, like the CLI). */
function inProcessFetch(): (input: string, init?: RequestInit) => Promise<Response> {
  const addr = `172.16.${Math.floor(Math.random() * 200)}.${Math.floor(Math.random() * 250)}`;
  return async (input, init) => {
    const u = new URL(input);
    const headers = new Headers(init?.headers);
    headers.set("x-forwarded-for", addr);
    const r = new Request(u, { method: init?.method, headers, body: init?.body });
    if (u.pathname === PLAY_ROUTES.join) return joinRoute(r);
    if (u.pathname === PLAY_ROUTES.state) return stateRoute(r);
    if (u.pathname === PLAY_ROUTES.answer) return answerRoute(r);
    return new Response("not found", { status: 404 });
  };
}

describe("bot simulator against the real participant API", () => {
  it("N bots play a full game; every rule holds in the database", async () => {
    const quiz = (await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title) VALUES ($1, 'Боти') RETURNING id", [host.hostId])).rows[0]?.id as number;
    for (const [i, q] of QUESTIONS.entries()) {
      await c.query("INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec) VALUES ($1,$2,$3,$4,$5,$6,$7)", [quiz, i, q.kind, q.text, JSON.stringify(q.options), JSON.stringify(q.correct), q.timeLimitSec]);
    }
    const game = await createGameFromQuiz(host, quiz);
    if (!game.ok) throw new Error(game.reason);
    const keys = (await c.query<{ idx: number; kind: QuestionDef["kind"]; options: string[]; correct: QuestionDef["correct"] }>("SELECT idx, kind, options, correct FROM game_questions WHERE game_id = $1 ORDER BY idx", [game.gameId])).rows;

    const N = 16;
    const abort = new AbortController();
    const driver = (async () => {
      // the host: start once everyone is in, move on as soon as each question ends
      const t0 = Date.now();
      for (;;) {
        const n = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM players WHERE game_id = $1", [game.gameId])).rows[0]?.n ?? 0;
        if (n >= N || Date.now() - t0 > 15_000) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await startGame(host, game.gameId, Date.now())).ok).toBe(true);
      for (;;) {
        const v = await hostGameState(host, game.gameId, Date.now());
        if (!v || v.phase === "finished") return;
        if (v.phase === "reveal") {
          await new Promise((r) => setTimeout(r, 300)); // let phones see the result
          await nextStep(host, game.gameId, Date.now());
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    })();

    const [report] = await Promise.all([
      runSimulation({
        transport: new HttpTransport("http://in-process", inProcessFetch()),
        code: game.code,
        bots: N,
        seed: 11,
        timeScale: 0.05,
        pollMs: 60,
        answerKey: (idx) => keys[idx] ?? null,
        names: ["Бот", "Оля"],
        signal: abort.signal,
        maxRunMs: 90_000,
      }),
      driver,
    ]);

    // joining: everyone in, names unique (case-insensitively) despite simultaneous same names
    expect(report.joined).toBe(N);
    expect(report.uniqueNames).toBe(true);
    const names = (await c.query<{ name_key: string }>("SELECT name_key FROM players WHERE game_id = $1", [game.gameId])).rows;
    expect(names).toHaveLength(N);

    // everyone reached the end
    expect(report.stats.every((s) => s.finalPhase === "finished")).toBe(true);

    // exactly-once: at most one stored answer per participant and question; bots agree with the DB
    const rows = (await c.query<{ player_id: number; idx: number; n: number }>("SELECT player_id, idx, count(*)::int AS n FROM answers WHERE game_id = $1 GROUP BY 1, 2", [game.gameId])).rows;
    expect(rows.every((r) => r.n === 1)).toBe(true);
    expect(report.accepted).toBe(rows.length);
    expect(rows.length).toBeGreaterThan(N * QUESTIONS.length * 0.5);

    // time boundary: nothing stored later than deadline + 5 s; late answers after that were rejected
    const late = (await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM answers a JOIN game_questions q ON q.game_id = a.game_id AND q.idx = a.idx
       WHERE a.game_id = $1 AND a.received_at > q.deadline_at + interval '5 seconds'`, [game.gameId])).rows[0]?.n;
    expect(late).toBe(0);
    // clock skew on phones (±5 min) was logged but never used: points come from server time only
    const skewed = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM answers WHERE game_id = $1 AND abs(client_ts - extract(epoch FROM received_at) * 1000) > 60000", [game.gameId])).rows[0]?.n ?? 0;
    expect(skewed).toBeGreaterThan(0);
    const bad = (await c.query<{ n: number }>("SELECT count(*)::int AS n FROM answers WHERE game_id = $1 AND (points > 1000 + 250 OR (is_correct AND points < 500) OR (NOT is_correct AND points <> 0))", [game.gameId])).rows[0]?.n;
    expect(bad).toBe(0);

    // scores: what the phones finally showed equals the sum of stored points
    const totals = (await c.query<{ name: string; score: number; sum: number }>(
      "SELECT p.name, p.score, coalesce(sum(a.points), 0)::int AS sum FROM players p LEFT JOIN answers a ON a.player_id = p.id WHERE p.game_id = $1 GROUP BY p.id",
      [game.gameId],
    )).rows;
    expect(totals.every((t) => t.score === t.sum)).toBe(true);
    const byName = new Map(totals.map((t) => [t.name, t.score]));
    for (const s of report.stats) expect(s.finalScore).toBe(byName.get(s.name));
  }, 120_000);
});
