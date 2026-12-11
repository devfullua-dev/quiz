import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GET as playEvents } from "../src/app/api/play/events/route";
import { GET as hostEvents } from "../src/app/api/host/games/[id]/events/route";
import { GET as screenEvents } from "../src/app/api/screen/[code]/events/route";
import { bus, GameBus, type GameEvent } from "../src/lib/bus";
import { closePool } from "../src/lib/db";
import { createGameFromQuiz } from "../src/lib/domain/games";
import { AUTO_FINISH_MS, finishInactiveGames, hostGameState, hostStep } from "../src/lib/domain/host";
import { joinGame, playerState, submitAnswer } from "../src/lib/domain/play";
import { closeDueQuestions } from "../src/lib/domain/timers";
import { viewsIdle } from "../src/lib/domain/views";
import { closeRedis } from "../src/lib/redis";
import type { HostSession } from "../src/lib/session";
import type { PushedQuestion } from "../src/sim/contract";
import { startWorker } from "../src/lib/worker";
import { cookieFor, req } from "./helpers/route-api";
import { TcpProxy, until } from "./helpers/tcp-proxy";

const url = process.env.TEST_DATABASE_URL as string;
const REDIS = new URL(process.env.REDIS_URL as string);
const PREFIX = `quiz-test-${randomUUID().slice(0, 8)}:game:`;
let c: Client;
let A: HostSession;
const CTL = "console-live-1";

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  A = { hostId: (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 1")).rows[0]?.id as number, name: "A", sid: "live" };
});
afterAll(async () => {
  await c.end();
  await closePool();
  await closeRedis();
});

async function makeGame(limitSec = 20): Promise<{ id: number; code: string }> {
  const quiz = (await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title) VALUES ($1, 'Живі') RETURNING id", [A.hostId])).rows[0]?.id as number;
  for (let i = 0; i < 2; i++) {
    await c.query("INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec) VALUES ($1,$2,'single',$3,$4,$5,$6)", [
      quiz, i, `Питання ${i}`, JSON.stringify(["так", "ні"]), JSON.stringify([0]), limitSec,
    ]);
  }
  const r = await createGameFromQuiz(A, quiz);
  if (!r.ok) throw new Error(r.reason);
  return { id: r.gameId, code: r.code };
}
async function join(code: string, name: string) {
  const r = await joinGame({ code, name, deviceId: randomUUID().replace(/-/g, "") }, { nowMs: Date.now(), ip: "10.5.5.5" });
  if (!r.ok) throw new Error(r.error);
  return r;
}
async function startAt(g: { id: number }, at: number) {
  await hostGameState(A, g.id, at, CTL);
  const r = await hostStep(A, g.id, "start", at, CTL);
  if (!r.ok) throw new Error(r.reason);
}
const statusOf = async (id: number) => (await c.query<{ status: string; v: string }>("SELECT status, state_version::text AS v FROM games WHERE id = $1", [id])).rows[0];

// =================================================================== bus between instances

describe("live bus between instances (Redis pub/sub)", () => {
  it("a signal published on one instance reaches listeners on the other, exactly once on each", async () => {
    const a = new GameBus({ instanceId: "a", redisUrl: REDIS.href, prefix: PREFIX });
    const b = new GameBus({ instanceId: "b", redisUrl: REDIS.href, prefix: PREFIX });
    try {
      await until(() => a.status() === "redis" && b.status() === "redis");
      await new Promise((r) => setTimeout(r, 200)); // psubscribe round trip
      const onA: GameEvent[] = [];
      const onB: GameEvent[] = [];
      a.subscribe(42, (e) => onA.push(e));
      b.subscribe(42, (e) => onB.push(e));
      b.subscribe(43, () => onB.push({ game: -1, kind: "state" })); // another game: must stay silent
      a.publish(42, "state");
      a.publish(42, "activity");
      await until(() => onB.length >= 2);
      await new Promise((r) => setTimeout(r, 200));
      expect(onA).toEqual([{ game: 42, kind: "state" }, { game: 42, kind: "activity" }]); // local, not echoed back via Redis
      expect(onB).toEqual([{ game: 42, kind: "state" }, { game: 42, kind: "activity" }]);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("Redis goes away: local delivery continues, mode 'local'; Redis returns: cross-instance delivery resumes without restart", async () => {
    const proxy = new TcpProxy(REDIS.hostname, Number(REDIS.port));
    const port = await proxy.start();
    const viaProxy = new URL(REDIS.href);
    viaProxy.hostname = "127.0.0.1";
    viaProxy.port = String(port);
    const a = new GameBus({ instanceId: "a", redisUrl: viaProxy.href, prefix: PREFIX });
    const b = new GameBus({ instanceId: "b", redisUrl: REDIS.href, prefix: PREFIX });
    const modes: string[] = [];
    a.onStatus((s) => modes.push(s));
    try {
      await until(() => a.status() === "redis" && b.status() === "redis");
      await new Promise((r) => setTimeout(r, 200));
      const onA: GameEvent[] = [];
      const onB: GameEvent[] = [];
      a.subscribe(7, (e) => onA.push(e));
      b.subscribe(7, (e) => onB.push(e));

      await proxy.stop(); // Redis "dies" for instance A
      await until(() => a.status() === "local");
      expect(() => a.publish(7, "state")).not.toThrow();
      expect(onA).toHaveLength(1); // its own clients still get it
      b.publish(7, "activity"); // B -> A is lost while A has no Redis (clients poll meanwhile)
      await new Promise((r) => setTimeout(r, 300));
      expect(onB).toEqual([{ game: 7, kind: "activity" }]);
      expect(onA).toHaveLength(1);

      await proxy.start(port); // Redis is back on the same address
      await until(() => a.status() === "redis", 15_000);
      await new Promise((r) => setTimeout(r, 300)); // re-subscribed automatically
      a.publish(7, "state");
      b.publish(7, "state");
      await until(() => onB.length >= 3 && onA.length >= 3);
      expect(modes).toEqual(["redis", "local", "redis"]); // connected, Redis lost, back — no flapping
    } finally {
      await a.close();
      await b.close();
      await proxy.stop();
    }
  }, 30_000);
});

// =================================================================== timers in the database

describe("question timers in PostgreSQL: exactly once across instances", () => {
  it("several workers at once close each due question exactly once; not-due questions are left alone", async () => {
    const now = Date.now();
    const due: number[] = [];
    for (let i = 0; i < 6; i++) {
      const g = await makeGame(5);
      await join(g.code, "Гравець");
      await startAt(g, now - 30_000); // deadline + 5 s grace long gone
      due.push(g.id);
    }
    const running = await makeGame(60);
    await join(running.code, "Гравець");
    await startAt(running, now);
    const before = new Map<number, number>();
    for (const id of due) before.set(id, Number((await statusOf(id))?.v));

    const results = await Promise.all([closeDueQuestions(now), closeDueQuestions(now), closeDueQuestions(now), closeDueQuestions(now)]);
    const all = results.flat().filter((id) => due.includes(id) || id === running.id);
    expect(all.sort()).toEqual([...due].sort()); // each due game exactly once, the running one never
    for (const id of due) {
      expect(await statusOf(id)).toEqual({ status: "reveal", v: String((before.get(id) ?? 0) + 1) });
      const ended = (await c.query("SELECT ended_at FROM game_questions WHERE game_id = $1 AND idx = 0", [id])).rows[0];
      expect(ended?.ended_at).not.toBeNull();
    }
    expect((await statusOf(running.id))?.status).toBe("question");
    expect((await closeDueQuestions(now)).filter((id) => due.includes(id))).toEqual([]);
  });

  it("a game locked by another worker is skipped (SKIP LOCKED), then picked up on the next tick", async () => {
    const now = Date.now();
    const g1 = await makeGame(5);
    const g2 = await makeGame(5);
    for (const g of [g1, g2]) {
      await join(g.code, "Гравець");
      await startAt(g, now - 30_000);
    }
    const other = new Client({ connectionString: url });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT id FROM games WHERE id = $1 FOR UPDATE", [g1.id]); // "another instance" holds it
      const first = await closeDueQuestions(now);
      expect(first).toContain(g2.id);
      expect(first).not.toContain(g1.id);
      await other.query("COMMIT");
    } finally {
      await other.end();
    }
    expect(await closeDueQuestions(now)).toContain(g1.id);
  });

  it("the last answer ends the question at once and signals it; a host step racing the timer applies once", async () => {
    const g = await makeGame();
    const p1 = await join(g.code, "Перша");
    const p2 = await join(g.code, "Другий");
    const events: GameEvent[] = [];
    const unsub = bus().subscribe(g.id, (e) => events.push(e));
    try {
      const T = Date.now();
      await startAt(g, T);
      await playerState(p1.token, T);
      await playerState(p2.token, T);
      await submitAnswer(p1.token, { idx: 0, payload: { kind: "choice", indexes: [0] }, requestId: "1" }, { nowMs: T + 100 });
      expect((await statusOf(g.id))?.status).toBe("question");
      await submitAnswer(p2.token, { idx: 0, payload: { kind: "choice", indexes: [1] }, requestId: "2" }, { nowMs: T + 200 });
      // materialised right after the commit (background check, no timer tick involved: the worker is off in tests)
      await until(async () => (await statusOf(g.id))?.status === "reveal", 3000);
      expect(events.map((e) => e.kind)).toEqual(["state", "activity", "activity", "state"]); // start, 2 answers, end
    } finally {
      unsub();
    }

    // host "close" and the timer race for the same question: exactly one transition
    const g2 = await makeGame(5);
    await join(g2.code, "Х");
    const t0 = Date.now() - 30_000;
    await startAt(g2, t0);
    const v0 = Number((await statusOf(g2.id))?.v);
    // (the step's own read may write the due end first: then neither "wins", but still one transition)
    const [step, timer] = await Promise.all([hostStep(A, g2.id, "close", Date.now(), CTL), closeDueQuestions(Date.now())]);
    expect(Number(step.ok) + Number(timer.includes(g2.id))).toBeLessThanOrEqual(1);
    expect(await statusOf(g2.id)).toEqual({ status: "reveal", v: String(v0 + 1) });
  });

  it("inactive games are swept once even with several sweepers", async () => {
    const g = await makeGame();
    await startAt(g, Date.now());
    const later = Date.now() + AUTO_FINISH_MS + 1000;
    const [x, y, z] = await Promise.all([finishInactiveGames(later), finishInactiveGames(later), finishInactiveGames(later)]);
    expect([...(x ?? []), ...(y ?? []), ...(z ?? [])].filter((id) => id === g.id)).toHaveLength(1);
    expect((await statusOf(g.id))?.status).toBe("finished");
  });

  it("the background worker closes questions on its own", async () => {
    const g = await makeGame(5);
    await join(g.code, "Гравець");
    await startAt(g, Date.now() - 30_000);
    const stop = startWorker();
    try {
      await until(async () => (await statusOf(g.id))?.status === "reveal", 8000, 200);
    } finally {
      stop();
    }
  });
});

// =================================================================== SSE endpoints

/** Read SSE frames from a Response until `pred` is satisfied. */
async function readEvents(res: Response, pred: (events: { event: string; data: string }[]) => boolean, timeoutMs = 5000) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  const events: { event: string; data: string }[] = [];
  let buf = "";
  const t0 = Date.now();
  while (!pred(events)) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout, got ${JSON.stringify(events)}`);
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const ev = /^event: (.*)$/m.exec(frame)?.[1];
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (ev && data) events.push({ event: ev, data });
    }
  }
  reader.releaseLock();
  return events;
}

describe("server-sent events", () => {
  it("phone stream: hello; a new question comes in the stream itself (recorded as shown); other steps are a change", async () => {
    const g = await makeGame();
    const p = await join(g.code, "Слухач");
    const abort = new AbortController();
    const res = await playEvents(new Request("http://localhost/api/play/events", { headers: { authorization: `Bearer ${p.token}` }, signal: abort.signal }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const hello = await readEvents(res, (e) => e.length >= 1);
    expect(hello[0]?.event).toBe("hello");
    expect(JSON.parse(hello[0]?.data ?? "{}")).toMatchObject({ instance: "test" });
    expect(bus().listenerCount(g.id)).toBe(1);

    await join(g.code, "Інший"); // activity: phones do not subscribe to it
    const before = Date.now();
    await startAt(g, before); // state: the question itself is pushed, no re-read needed
    const got = await readEvents(res, (e) => e.length >= 1);
    expect(got[0]?.event).toBe("question");
    const pushed = JSON.parse(got[0]?.data ?? "{}") as PushedQuestion;
    expect(pushed.question).toEqual({ idx: 0, kind: "single", text: "Питання 0", options: ["так", "ні"], timeLimitSec: 20, imageUrl: null });
    expect(pushed.version).toBe(Number((await statusOf(g.id))?.v));
    expect(pushed.remainingMs).toBeGreaterThan(15_000);
    expect(pushed.remainingMs).toBeLessThanOrEqual(20_000);
    // nothing secret on the wire: no token, no answer key
    expect(JSON.stringify(got)).not.toContain(p.token);
    expect(got[0]?.data).not.toContain("correct");
    // the push is the delivery: the server recorded "shown at" for this phone (its answering time starts there)
    await viewsIdle();
    const shown = await c.query<{ ms: string }>("SELECT (extract(epoch FROM shown_at) * 1000)::bigint::text AS ms FROM question_views WHERE player_id = $1 AND idx = 0", [p.playerId]);
    expect(Number(shown.rows[0]?.ms)).toBeGreaterThanOrEqual(before);
    expect(Number(shown.rows[0]?.ms)).toBeLessThanOrEqual(Date.now());
    // seen already (it may have answered): pause and resume come as a plain change, the phone re-reads
    expect((await hostStep(A, g.id, "pause", Date.now(), CTL)).ok).toBe(true);
    expect(await readEvents(res, (e) => e.length >= 1)).toEqual([{ event: "change", data: '{"k":"state"}' }]);
    expect((await hostStep(A, g.id, "resume", Date.now(), CTL)).ok).toBe(true);
    expect(await readEvents(res, (e) => e.length >= 1)).toEqual([{ event: "change", data: '{"k":"state"}' }]);

    abort.abort();
    await until(() => bus().listenerCount(g.id) === 0, 2000);
  });

  it("host and screen streams also get activity (joins, answers); access is checked", async () => {
    const g = await makeGame();
    const ctx = { params: Promise.resolve({ id: String(g.id) }) };
    const abort = new AbortController();
    const host = await hostEvents(new Request(`http://localhost/api/host/games/${g.id}/events`, { headers: { cookie: cookieFor(A) }, signal: abort.signal }), ctx);
    const screen = await screenEvents(new Request(`http://localhost/api/screen/${g.code}/events`, { signal: abort.signal }), { params: Promise.resolve({ code: g.code }) });
    await readEvents(host, (e) => e.length >= 1);
    await readEvents(screen, (e) => e.length >= 1);
    await join(g.code, "Новенька");
    expect(await readEvents(host, (e) => e.length >= 1)).toEqual([{ event: "change", data: '{"k":"activity"}' }]);
    expect(await readEvents(screen, (e) => e.length >= 1)).toEqual([{ event: "change", data: '{"k":"activity"}' }]);
    abort.abort();

    expect((await hostEvents(req(`/api/host/games/${g.id}/events`), { params: Promise.resolve({ id: String(g.id) }) })).status).toBe(401);
    const other = { hostId: (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id OFFSET 1 LIMIT 1")).rows[0]?.id as number, name: "B", sid: "b" };
    expect((await hostEvents(req(`/api/host/games/${g.id}/events`, { cookie: cookieFor(other) }), { params: Promise.resolve({ id: String(g.id) }) })).status).toBe(403);
    expect((await playEvents(req("/api/play/events", { headers: { authorization: "Bearer " + "z".repeat(40) } }))).status).toBe(401);
    expect((await screenEvents(req("/api/screen/000000/events"), { params: Promise.resolve({ code: "000000" }) })).status).toBe(404);
  });
});
