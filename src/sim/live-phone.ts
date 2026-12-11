import type { AnswerPayload } from "../lib/domain/questions";
import { between, type Rand } from "../lib/rand";
import { guessAnswer, makeAnswer } from "./answer-gen";
import type { AnswerKey } from "./bot";
import { PLAY_ROUTES, type AnswerResult, type JoinResult, type PlayerView, type PublicQuestion, type PushedQuestion } from "./contract";

/**
 * A participant phone for load tests that behaves like the real /play page in Task 5:
 * a live SSE connection (reconnecting through the load balancer when an instance dies), state
 * re-read on every signal, a new question taken from the stream push (no request), slow safety polling (10 s; 1 s while the stream is down or the server
 * reports bus "local"), answers retried with the same requestId until the server replies.
 */
export interface Metrics {
  record(kind: string, ms: number, status: number | "net"): void;
}

export interface LivePhoneOptions {
  base: string;
  code: string;
  name: string;
  deviceId: string;
  rand: Rand;
  metrics: Metrics;
  answerKey?: AnswerKey;
  /** Reaction as a fraction of the time limit. */
  reaction: readonly [number, number];
  accuracy: number;
  skipProb: number;
  doubleProb: number;
  signal: AbortSignal;
  /**
   * Optional connection pools (undici dispatchers) for requests and for the long-lived streams.
   * One load generator plays thousands of phones from ONE machine: without shared keep-alive
   * pools every burst opens new sockets and the client runs out of local ports (TIME_WAIT).
   */
  apiDispatcher?: unknown;
  streamDispatcher?: unknown;
  /** fetch implementation matching the dispatchers (undici's own fetch); default: global fetch. */
  fetch?: FetchLike;
}

export type InitWithDispatcher = RequestInit & { dispatcher?: unknown };
export type FetchLike = (url: string, init: InitWithDispatcher) => Promise<Response>;

export interface PhoneAnswer {
  idx: number;
  requestId: string;
  status: AnswerResult["status"] | "gave_up";
  reason?: string;
  attempts: number;
  double: boolean;
}

export class LivePhone {
  token: string | null = null;
  playerName = "";
  instance: string | null = null;
  connected = false;
  reconnects = 0;
  finalPhase: PlayerView["phase"] | "none" = "none";
  finalScore = 0;
  joinError: string | null = null;
  readonly answers: PhoneAnswer[] = [];
  /** idx -> ms from the host step to this phone seeing the new phase. */
  readonly seenQuestionAt = new Map<number, number>();
  readonly seenRevealAt = new Map<number, number>();
  /** idx -> what this phone was shown after the question (score, place, gap): checked against a recount. */
  readonly results = new Map<number, { points: number; score: number; rank: number; gapToNext: number | null }>();
  private handled = new Set<number>();
  /** Newest state version seen (a read that left before a push must not count as newer). */
  private version = -1;
  private busMode: "redis" | "local" = "redis";
  private reading: Promise<void> | null = null;
  private readAgain = false;
  private done!: () => void;
  readonly finished = new Promise<void>((r) => (this.done = r));
  private seq = 0;

  /**
   * This phone's own abort signal, linked ONCE to the run-wide one. Thousands of phones adding a
   * listener per sleep/request to one shared signal made every addEventListener scan a growing list
   * (quadratic): the generator froze at 100 % CPU mid-run while the servers sat idle.
   */
  private readonly signal: AbortSignal;

  constructor(private readonly o: LivePhoneOptions) {
    const ac = new AbortController();
    if (o.signal.aborted) ac.abort();
    else o.signal.addEventListener("abort", () => ac.abort(), { once: true });
    this.signal = ac.signal;
  }

  private async http(kind: string, path: string, init: RequestInit, timeoutMs = 15_000): Promise<{ status: number; body: unknown }> {
    const t0 = performance.now();
    try {
      const opts: InitWithDispatcher = { ...init, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), this.signal]), dispatcher: this.o.apiDispatcher };
      const res = await (this.o.fetch ?? fetch)(this.o.base + path, opts);
      const text = await res.text();
      this.o.metrics.record(kind, performance.now() - t0, res.status);
      let body: unknown = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
      return { status: res.status, body };
    } catch {
      this.o.metrics.record(kind, performance.now() - t0, "net");
      return { status: 0, body: null };
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => {
      if (this.signal.aborted) return r();
      const onAbort = () => (clearTimeout(t), r());
      const t = setTimeout(() => (this.signal.removeEventListener("abort", onAbort), r()), ms);
      this.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private get stopped(): boolean {
    return this.signal.aborted || this.finalPhase === "finished" || this.finalPhase === "kicked";
  }

  async join(): Promise<boolean> {
    let name = this.o.name;
    for (let attempt = 0; attempt < 40 && !this.signal.aborted; attempt++) {
      const r = await this.http("join", PLAY_ROUTES.join, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: this.o.code, name, deviceId: this.o.deviceId }),
      });
      if (r.status === 200) {
        const b = r.body as Extract<JoinResult, { ok: true }>;
        this.token = b.token;
        this.playerName = b.name;
        return true;
      }
      const err = (r.body as { error?: string } | null)?.error;
      if (err === "name_taken") name = `${this.o.name}-${attempt + 2}`;
      else if (r.status === 0 || r.status >= 500 || err === "rate_limited") await this.sleep(500 + attempt * 200);
      else {
        this.joinError = err ?? `HTTP ${r.status}`;
        return false;
      }
    }
    this.joinError ??= "gave_up";
    return false;
  }

  /** Run until the game is finished (or aborted). */
  async run(): Promise<void> {
    if (!(await this.join())) {
      this.done();
      return;
    }
    void this.live();
    void this.poll();
    await this.finished;
  }

  private async poll(): Promise<void> {
    while (!this.stopped) {
      await this.sleep(this.connected && this.busMode === "redis" ? 10_000 : 1000);
      if (!this.stopped) void this.readState();
    }
  }

  private async live(): Promise<void> {
    let backoff = 1000;
    while (!this.stopped) {
      const ac = new AbortController();
      const stop = () => ac.abort();
      this.signal.addEventListener("abort", stop, { once: true });
      try {
        const opts: InitWithDispatcher = {
          headers: { authorization: `Bearer ${this.token as string}`, accept: "text/event-stream" },
          signal: ac.signal,
          dispatcher: this.o.streamDispatcher,
        };
        const res = await (this.o.fetch ?? fetch)(this.o.base + "/api/play/events", opts);
        if (res.status !== 200 || !res.body) throw new Error(`HTTP ${res.status}`);
        this.connected = true;
        backoff = 1000;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        while (!this.stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let at: number;
          while ((at = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, at);
            buf = buf.slice(at + 2);
            const ev = /^event: (.*)$/m.exec(frame)?.[1];
            const data = /^data: (.*)$/m.exec(frame)?.[1];
            if (!ev || !data) continue;
            const d = JSON.parse(data) as { instance?: string; bus?: "redis" | "local" };
            if (d.bus) this.busMode = d.bus;
            if (ev === "hello") {
              this.instance = d.instance ?? null;
              void this.readState();
            } else if (ev === "question") {
              this.onQuestion(JSON.parse(data) as PushedQuestion);
            } else if (ev === "change") {
              // real phones are spread by their networks; do not let 1 500 reads leave in the same millisecond
              const jitter = between(this.o.rand, 0, 300);
              setTimeout(() => void this.readState(), jitter);
            }
          }
        }
        ac.abort();
      } catch {
        /* instance gone / network: reconnect */
      } finally {
        this.signal.removeEventListener("abort", stop);
      }
      const wasConnected = this.connected;
      this.connected = false;
      this.instance = null;
      if (this.stopped) break;
      if (wasConnected) this.reconnects++; // the stream broke mid-game (instance stopped, network)
      await this.sleep(backoff + between(this.o.rand, 0, 500));
      backoff = Math.min(backoff * 2, 5000);
    }
  }

  /** Coalesced: at most one state read in flight plus one follow-up. */
  private readState(): Promise<void> {
    if (this.reading) {
      this.readAgain = true;
      return this.reading;
    }
    this.reading = (async () => {
      try {
        do {
          this.readAgain = false;
          await this.readOnce();
        } while (this.readAgain && !this.stopped);
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }

  private async readOnce(): Promise<void> {
    const r = await this.http("state", PLAY_ROUTES.state, { headers: { authorization: `Bearer ${this.token as string}` } });
    if (r.status !== 200) return;
    const v = r.body as PlayerView;
    if (v.version < this.version) return;
    this.version = v.version;
    this.finalScore = v.score;
    const now = Date.now();
    if (v.question && v.phase === "question" && !this.seenQuestionAt.has(v.question.idx)) this.seenQuestionAt.set(v.question.idx, now);
    if (v.result && (v.phase === "reveal" || v.phase === "finished") && !this.seenRevealAt.has(v.result.idx)) {
      this.seenRevealAt.set(v.result.idx, now);
      this.results.set(v.result.idx, { points: v.result.points, score: v.result.score, rank: v.result.rank, gapToNext: v.result.gapToNext });
    }
    if (v.phase === "finished" || v.phase === "kicked") {
      this.finalPhase = v.phase;
      this.done();
      return;
    }
    const q = v.question;
    if (v.phase === "question" && q && !v.answered && !this.handled.has(q.idx)) {
      this.handled.add(q.idx);
      void this.answer(q, v.remainingMs ?? q.timeLimitSec * 1000);
    }
  }

  private onQuestion(p: PushedQuestion): void {
    if (p.version <= this.version || this.stopped) return;
    this.version = p.version;
    const q = p.question;
    if (!this.seenQuestionAt.has(q.idx)) this.seenQuestionAt.set(q.idx, Date.now());
    if (!this.handled.has(q.idx)) {
      this.handled.add(q.idx);
      void this.answer(q, p.remainingMs);
    }
  }

  private async answer(q: PublicQuestion, remainingMs: number): Promise<void> {
    const r = this.o.rand;
    if (r() < this.o.skipProb) return;
    const appeared = performance.now();
    const delay = Math.min(between(r, this.o.reaction[0], this.o.reaction[1]) * q.timeLimitSec * 1000, Math.max(0, remainingMs - 1500));
    const key = this.o.answerKey?.(q.idx) ?? null;
    const payload: AnswerPayload = key ? makeAnswer(r, key, r() < this.o.accuracy) : guessAnswer(r, q);
    const double = r() < this.o.doubleProb;
    await this.sleep(delay);
    if (this.signal.aborted) return;
    const elapsed = Math.round(performance.now() - appeared);
    const send = (isDouble: boolean) => this.submit(q.idx, payload, elapsed, isDouble);
    if (double) await Promise.all([send(false), send(true)]);
    else await send(false);
  }

  private async submit(idx: number, payload: AnswerPayload, clientElapsedMs: number, double: boolean): Promise<void> {
    const requestId = `${this.o.deviceId}:${idx}:${++this.seq}`;
    for (let attempt = 1; attempt <= 30 && !this.signal.aborted; attempt++) {
      const r = await this.http("answer", PLAY_ROUTES.answer, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.token as string}` },
        body: JSON.stringify({ idx, payload, requestId, clientTs: Date.now(), clientElapsedMs }),
      });
      if (r.status === 200) {
        const b = r.body as AnswerResult;
        this.answers.push({ idx, requestId, status: b.status, reason: b.reason, attempts: attempt, double });
        return;
      }
      if (r.status !== 0 && r.status < 500) {
        this.answers.push({ idx, requestId, status: "rejected", reason: `HTTP ${r.status}`, attempts: attempt, double });
        return;
      }
      await this.sleep(Math.min(250 * attempt, 2000)); // same requestId: the server keeps at most one answer
    }
    this.answers.push({ idx, requestId, status: "gave_up", attempts: 30, double });
  }
}
