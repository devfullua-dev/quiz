import { describe, expect, it } from "vitest";
import { validateQuestion, type QuestionDef } from "../src/lib/domain/questions";
import { rng } from "../src/lib/rand";
import { Bot, PROFILES, type BotProfile } from "../src/sim/bot";
import { NetworkError, PLAY_ROUTES } from "../src/sim/contract";
import { HttpTransport } from "../src/sim/http-transport";
import { runSimulation } from "../src/sim/run";
import { makeQuestions } from "../scripts/seed-data";
import { FakePlayServer } from "./helpers/fake-play-server";

const QUESTION_MS = 1500;
const REVEAL_MS = 250;
const SCALE = 0.025; // disconnects 2–20 s -> 50–500 ms, tab closes 1–10 s -> 25–250 ms
const questions: QuestionDef[] = makeQuestions(rng(42), 4);
const key = (idx: number) => questions[idx] ?? null;

async function startWhenJoined(server: FakePlayServer, n: number): Promise<void> {
  const t0 = Date.now();
  while (server.players.size < n && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 10));
  await server.play(REVEAL_MS);
}

describe("bot simulator against the participant API contract", () => {
  it("questions used by the bots are valid", () => {
    for (const q of questions) expect(validateQuestion(q)).toEqual([]);
  });

  it("N bots with mixed profiles join with unique names, answer at most once per question and finish", async () => {
    const server = new FakePlayServer("123456", questions, QUESTION_MS);
    const N = 24;
    const [report] = await Promise.all([
      runSimulation({ transport: server, code: "123456", bots: N, seed: 7, timeScale: SCALE, pollMs: 40, answerKey: key, names: ["Бот", "Аня"] }),
      startWhenJoined(server, N),
    ]);

    // Simultaneous joins with the same names end with unique names.
    expect(report.joined).toBe(N);
    expect(report.uniqueNames).toBe(true);
    expect(report.stats.reduce((n, s) => n + s.nameRetries, 0)).toBeGreaterThan(0);

    // At most one accepted answer per bot per question, and the server agrees.
    for (const s of report.stats) {
      const acceptedIdx = s.answers.filter((a) => a.status === "accepted").map((a) => a.idx);
      expect(new Set(acceptedIdx).size).toBe(acceptedIdx.length);
    }
    expect(report.accepted).toBe(server.answers.size);
    expect(server.answers.size).toBeLessThanOrEqual(N * questions.length);
    expect(server.answers.size).toBeGreaterThan(N * questions.length * 0.6);

    // Everyone saw the end of the game.
    expect(report.stats.every((s) => s.finalPhase === "finished")).toBe(true);

    // Different speeds per profile.
    const bp = report.byProfile;
    expect(bp.fast?.avgReactionMs).toBeLessThan(bp.average?.avgReactionMs as number);
    expect(bp.average?.avgReactionMs).toBeLessThan(bp.slow?.avgReactionMs as number);

    // Network trouble happened (flaky profile) and was survived.
    expect(report.disconnects).toBeGreaterThan(0);
    expect(report.networkErrors).toBeGreaterThan(0);
  }, 30_000);

  it("a bot that loses the network for 2–20 s (scaled) retries the SAME request and is counted once", async () => {
    const server = new FakePlayServer("222222", questions, QUESTION_MS);
    const profile: BotProfile = { ...PROFILES.fast, label: "offline", reaction: [0.05, 0.1], dropProb: 1, closeProb: 0, doubleProb: 0, skipProb: 0, lateProb: 0 };
    const bot = new Bot({ transport: server, code: "222222", name: "Офлайн", deviceId: "d1", profile, rand: rng(3), clockSkewMs: 0, timeScale: SCALE, pollMs: 30, answerKey: key });
    const [stats] = await Promise.all([bot.run(), startWhenJoined(server, 1)]);
    expect(stats.disconnects).toHaveLength(questions.length);
    for (const d of stats.disconnects) {
      expect(d).toBeGreaterThanOrEqual(2000 * SCALE);
      expect(d).toBeLessThanOrEqual(20000 * SCALE);
    }
    const accepted = stats.answers.filter((a) => a.status === "accepted");
    expect(accepted).toHaveLength(questions.length);
    expect(accepted.every((a) => a.attempts > 1)).toBe(true);
    // every retry reused the request id -> exactly one stored answer per question
    expect(server.answers.size).toBe(questions.length);
    for (const a of accepted) expect(server.answers.get(`1:${a.idx}`)?.requestId).toBe(a.requestId);
  }, 30_000);

  it("double taps / a second tab produce one accepted answer and one duplicate", async () => {
    const server = new FakePlayServer("333333", questions, QUESTION_MS);
    const profile: BotProfile = { ...PROFILES.fast, label: "double", dropProb: 0, closeProb: 0, doubleProb: 1, skipProb: 0, lateProb: 0 };
    const bot = new Bot({ transport: server, code: "333333", name: "Дубль", deviceId: "d2", profile, rand: rng(4), clockSkewMs: 0, pollMs: 30, answerKey: key });
    const [stats] = await Promise.all([bot.run(), startWhenJoined(server, 1)]);
    for (let idx = 0; idx < questions.length; idx++) {
      const forIdx = stats.answers.filter((a) => a.idx === idx).map((a) => a.status).sort();
      expect(forIdx).toEqual(["accepted", "duplicate"]);
    }
    expect(server.answers.size).toBe(questions.length);
  }, 30_000);

  it("closing and reopening the tab resumes from server state without answering twice", async () => {
    const server = new FakePlayServer("444444", questions, QUESTION_MS);
    const profile: BotProfile = { ...PROFILES.fast, label: "closer", reaction: [0.05, 0.1], dropProb: 0, closeProb: 1, doubleProb: 0, skipProb: 0, lateProb: 0 };
    const bot = new Bot({ transport: server, code: "444444", name: "Вкладка", deviceId: "d3", profile, rand: rng(5), clockSkewMs: 0, timeScale: SCALE, pollMs: 30, answerKey: key });
    const [stats] = await Promise.all([bot.run(), startWhenJoined(server, 1)]);
    expect(stats.tabCloses).toBeGreaterThanOrEqual(questions.length);
    expect(stats.resumedAfterClose).toBe(stats.tabCloses);
    expect(stats.answers.filter((a) => a.status === "duplicate")).toHaveLength(0);
    expect(stats.answers.filter((a) => a.status === "accepted")).toHaveLength(questions.length);
    expect(stats.finalPhase).toBe("finished");
  }, 30_000);

  it("a skewed phone clock changes only the diagnostic clientTs; a late tap is rejected by the server", async () => {
    const server = new FakePlayServer("555555", questions, QUESTION_MS);
    const skew = -4 * 60_000; // phone is 4 minutes behind
    const late: BotProfile = { ...PROFILES.fast, label: "late", dropProb: 0, closeProb: 0, doubleProb: 0, skipProb: 0, lateProb: 1 };
    const ontime: BotProfile = { ...PROFILES.fast, label: "ontime", dropProb: 0, closeProb: 0, doubleProb: 0, skipProb: 0, lateProb: 0 };
    const b1 = new Bot({ transport: server, code: "555555", name: "Поспішає", deviceId: "d4", profile: ontime, rand: rng(6), clockSkewMs: skew, pollMs: 30, answerKey: key });
    const b2 = new Bot({ transport: server, code: "555555", name: "Запізнюється", deviceId: "d5", profile: late, rand: rng(7), clockSkewMs: skew, pollMs: 30, answerKey: key });
    const [s1, s2] = await Promise.all([b1.run(), b2.run(), startWhenJoined(server, 2)]);
    for (const a of server.answers.values()) {
      // the server's own receive time differs from the phone's clock by the skew (± network)
      expect(Math.abs(a.receivedAt - a.clientTs + skew)).toBeLessThan(200);
      // elapsed is measured on the server and stays within the question time
      expect(a.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(a.elapsedMs).toBeLessThanOrEqual(QUESTION_MS + 50);
    }
    expect(s1.answers.filter((a) => a.status === "accepted")).toHaveLength(questions.length);
    expect(s2.answers.length).toBeGreaterThan(0);
    expect(s2.answers.every((a) => a.status === "rejected" && (a.reason === "too_late" || a.reason === "not_current"))).toBe(true);
  }, 30_000);

  it("can be stopped with an AbortSignal", async () => {
    const server = new FakePlayServer("666666", questions, QUESTION_MS);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const report = await runSimulation({ transport: server, code: "666666", bots: 5, seed: 1, pollMs: 20, signal: ac.signal });
    expect(report.joined).toBe(5);
    expect(report.stats.every((s) => s.finalPhase === "aborted")).toBe(true);
  });
});

describe("HTTP transport uses the participant endpoints", () => {
  it("maps join / state / answer to the /api/play routes", async () => {
    const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
    const fetchFn = async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith(PLAY_ROUTES.join)) return Response.json({ playerId: 1, token: "t", name: "Аня" });
      if (url.endsWith(PLAY_ROUTES.state)) return Response.json({ version: 1, phase: "lobby", playerName: "Аня", questionCount: 10, question: null, remainingMs: null, answered: false, score: 0, result: null, joinOpen: true });
      return Response.json({ status: "accepted" });
    };
    const t = new HttpTransport("http://lb", fetchFn);
    expect(await t.join({ code: "123456", name: "Аня", deviceId: "dev" })).toEqual({ ok: true, playerId: 1, token: "t", name: "Аня" });
    expect((await t.state("t")).phase).toBe("lobby");
    expect(await t.answer("t", { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "r1", clientTs: 1 })).toEqual({ status: "accepted" });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", "http://lb/api/play/join"],
      ["GET", "http://lb/api/play/state"],
      ["POST", "http://lb/api/play/answer"],
    ]);
    expect(calls[1]?.headers.get("authorization")).toBe("Bearer t");
    expect(calls[2]?.body).toEqual({ idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "r1", clientTs: 1 });
  });

  it("turns a dead network and 502/503 from the balancer into NetworkError, 409 into a protocol answer", async () => {
    const down = new HttpTransport("http://lb", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(down.state("t")).rejects.toBeInstanceOf(NetworkError);
    const lb503 = new HttpTransport("http://lb", async () => new Response("", { status: 503 }));
    await expect(lb503.answer("t", { idx: 0, payload: { kind: "number", value: 1 }, requestId: "r", clientTs: 0 })).rejects.toBeInstanceOf(NetworkError);
    const taken = new HttpTransport("http://lb", async () => Response.json({ error: "name_taken" }, { status: 409 }));
    expect(await taken.join({ code: "123456", name: "Аня", deviceId: "d" })).toEqual({ ok: false, error: "name_taken", message: undefined });
  });
});
