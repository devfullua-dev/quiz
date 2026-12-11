import type { AnswerPayload, QuestionDef } from "../lib/domain/questions";
import { between, type Rand } from "../lib/rand";
import { guessAnswer, makeAnswer } from "./answer-gen";
import { NetworkError, type AnswerResult, type PlayerView, type PlayTransport, type PublicQuestion, type RejectReason } from "./contract";

/**
 * One simulated participant. It behaves like a real phone:
 *  - polls its state through the participant API (the same endpoints as /play);
 *  - answers each question once, after a profile-specific reaction time, sometimes wrong;
 *  - loses the network for 2–20 s (requests fail, the pending answer is retried with the same
 *    idempotency key once the network is back);
 *  - closes the tab and comes back (forgets everything but its token, resumes from server state);
 *  - double-taps (two concurrent submissions from "two tabs");
 *  - has a skewed wall clock (± minutes) — it only affects the diagnostic `clientTs`.
 */
export interface BotProfile {
  label: string;
  /** Reaction time as a fraction of the question time limit. */
  reaction: readonly [number, number];
  /** Probability of a correct answer when the answer key is known. */
  accuracy: number;
  /** Per question: probability of losing the network around the moment of answering. */
  dropProb: number;
  /** Per question: probability of closing the tab and coming back. */
  closeProb: number;
  /** Per answer: probability of a double tap (second concurrent submission). */
  doubleProb: number;
  /** Per question: probability of not answering at all. */
  skipProb: number;
  /** Per question: probability of answering after the time is up (expects a rejection). */
  lateProb: number;
}

export const PROFILES = {
  fast: { label: "fast", reaction: [0.05, 0.25], accuracy: 0.85, dropProb: 0.02, closeProb: 0.02, doubleProb: 0.1, skipProb: 0.01, lateProb: 0 },
  average: { label: "average", reaction: [0.2, 0.6], accuracy: 0.65, dropProb: 0.05, closeProb: 0.03, doubleProb: 0.05, skipProb: 0.03, lateProb: 0.01 },
  slow: { label: "slow", reaction: [0.55, 0.9], accuracy: 0.45, dropProb: 0.05, closeProb: 0.05, doubleProb: 0.02, skipProb: 0.05, lateProb: 0.03 },
  flaky: { label: "flaky", reaction: [0.1, 0.5], accuracy: 0.6, dropProb: 0.35, closeProb: 0.2, doubleProb: 0.2, skipProb: 0.02, lateProb: 0.02 },
} as const satisfies Record<string, BotProfile>;

export type AnswerKey = (idx: number) => Pick<QuestionDef, "kind" | "options" | "correct"> | null;

export interface BotOptions {
  transport: PlayTransport;
  code: string;
  name: string;
  deviceId: string;
  profile: BotProfile;
  rand: Rand;
  /** Phone wall clock offset from real time, ms (positive = phone is ahead). */
  clockSkewMs: number;
  /** Multiplies the 2–20 s disconnects and 1–10 s tab closes (tests use < 1). */
  timeScale?: number;
  pollMs?: number;
  answerKey?: AnswerKey;
  signal?: AbortSignal;
  /** Hard stop for one bot (ms). */
  maxRunMs?: number;
}

export interface SentAnswer {
  idx: number;
  requestId: string;
  status: AnswerResult["status"] | "gave_up";
  reason?: RejectReason;
  /** Real time between the question appearing for the bot and the bot tapping an answer. */
  reactionMs: number;
  clientTs: number;
  sentAt: number;
  intendedLate: boolean;
  double: boolean;
  /** Number of sends of this request (> 1 = retried after a network failure). */
  attempts: number;
}

export interface BotStats {
  name: string;
  deviceId: string;
  profile: string;
  clockSkewMs: number;
  joined: boolean;
  joinError?: string;
  nameRetries: number;
  answers: SentAnswer[];
  networkErrors: number;
  disconnects: number[];
  tabCloses: number;
  resumedAfterClose: number;
  finalPhase: PlayerView["phase"] | "aborted" | "timeout";
  finalScore: number;
}

const DISCONNECT_MIN_MS = 2_000;
const DISCONNECT_MAX_MS = 20_000;
const CLOSE_MIN_MS = 1_000;
const CLOSE_MAX_MS = 10_000;

export class Bot {
  readonly stats: BotStats;
  private token: string | null = null; // the only thing that survives a "tab close" (localStorage)
  private offlineUntil = 0;
  private handled = new Set<number>(); // in-memory tab state: lost on tab close
  private readonly scale: number;
  private readonly pollMs: number;
  private seq = 0;

  constructor(private readonly o: BotOptions) {
    this.scale = o.timeScale ?? 1;
    this.pollMs = o.pollMs ?? 500;
    this.stats = {
      name: o.name, deviceId: o.deviceId, profile: o.profile.label, clockSkewMs: o.clockSkewMs, joined: false, nameRetries: 0,
      answers: [], networkErrors: 0, disconnects: [], tabCloses: 0, resumedAfterClose: 0, finalPhase: "aborted", finalScore: 0,
    };
  }

  private clientNow(): number {
    return Date.now() + this.o.clockSkewMs;
  }

  private stopped(): boolean {
    return this.o.signal?.aborted === true;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (ms <= 0 || this.stopped()) return resolve();
      const t = setTimeout(done, ms);
      const signal = this.o.signal;
      const onAbort = () => done();
      function done() {
        clearTimeout(t);
        signal?.removeEventListener("abort", onAbort); // never leave listeners piling up on a shared signal
        resolve();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Every request goes through the simulated network: while offline it fails like a dead fetch. */
  private async net<T>(fn: () => Promise<T>): Promise<T> {
    if (Date.now() < this.offlineUntil) {
      await this.sleep(Math.min(this.pollMs, this.offlineUntil - Date.now()));
      this.stats.networkErrors++;
      throw new NetworkError("offline");
    }
    try {
      return await fn();
    } catch (e) {
      if (e instanceof NetworkError) this.stats.networkErrors++;
      throw e;
    }
  }

  private goOffline(): void {
    const ms = between(this.o.rand, DISCONNECT_MIN_MS, DISCONNECT_MAX_MS) * this.scale;
    this.offlineUntil = Date.now() + ms;
    this.stats.disconnects.push(Math.round(ms));
  }

  private async closeTab(): Promise<void> {
    this.stats.tabCloses++;
    this.handled = new Set(); // page state is gone; only the token in "localStorage" remains
    await this.sleep(between(this.o.rand, CLOSE_MIN_MS, CLOSE_MAX_MS) * this.scale);
    this.stats.resumedAfterClose++;
  }

  async join(): Promise<boolean> {
    let name = this.o.name;
    for (let attempt = 0; attempt < 30 && !this.stopped(); attempt++) {
      try {
        const r = await this.net(() => this.o.transport.join({ code: this.o.code, name, deviceId: this.o.deviceId }));
        if (r.ok) {
          this.token = r.token;
          this.stats.name = r.name;
          this.stats.joined = true;
          return true;
        }
        if (r.error === "name_taken") {
          this.stats.nameRetries++;
          name = `${this.o.name} ${attempt + 2}`;
          continue;
        }
        if (r.error === "rate_limited") {
          await this.sleep(this.pollMs * 2);
          continue;
        }
        this.stats.joinError = r.error;
        return false;
      } catch (e) {
        if (!(e instanceof NetworkError)) {
          this.stats.joinError = e instanceof Error ? e.message : String(e);
          return false;
        }
        await this.sleep(this.pollMs);
      }
    }
    this.stats.joinError ??= "gave_up";
    return false;
  }

  async run(): Promise<BotStats> {
    const deadline = Date.now() + (this.o.maxRunMs ?? 6 * 3600_000);
    if (!(await this.join())) {
      this.stats.finalPhase = "aborted";
      return this.stats;
    }
    const token = this.token as string;
    const pending: Promise<void>[] = [];
    while (!this.stopped()) {
      if (Date.now() > deadline) {
        this.stats.finalPhase = "timeout";
        break;
      }
      let view: PlayerView;
      try {
        view = await this.net(() => this.o.transport.state(token));
      } catch (e) {
        if (!(e instanceof NetworkError)) throw e;
        continue;
      }
      this.stats.finalScore = view.score;
      if (view.phase === "finished" || view.phase === "kicked") {
        this.stats.finalPhase = view.phase;
        break;
      }
      const q = view.question;
      if (view.phase === "question" && q && !view.answered && !this.handled.has(q.idx)) {
        this.handled.add(q.idx);
        // Answering runs alongside polling, like a UI where the tap and the live updates are independent.
        await this.playQuestion(token, q, view.remainingMs ?? q.timeLimitSec * 1000, pending);
      }
      await this.sleep(this.pollMs);
    }
    await Promise.all(pending);
    if (this.stopped() && this.stats.finalPhase !== "finished" && this.stats.finalPhase !== "kicked") this.stats.finalPhase = "aborted";
    return this.stats;
  }

  private async playQuestion(token: string, q: PublicQuestion, remainingMs: number, pending: Promise<void>[]): Promise<void> {
    const p = this.o.profile;
    const r = this.o.rand;
    const appearedAt = Date.now();
    if (r() < p.closeProb && r() < 0.5) {
      // Close the tab before answering; after coming back the bot re-reads state and answers if time remains.
      await this.closeTab();
      return;
    }
    if (r() < p.skipProb) return;
    const late = r() < p.lateProb;
    const limitMs = q.timeLimitSec * 1000;
    const delay = late ? remainingMs + 300 : Math.min(between(r, p.reaction[0], p.reaction[1]) * limitMs, Math.max(0, remainingMs - 150));
    const willDrop = r() < p.dropProb;
    const willClose = r() < p.closeProb;
    const double = r() < p.doubleProb;
    const key = this.o.answerKey?.(q.idx) ?? null;
    const payload = key ? makeAnswer(r, key, r() < p.accuracy) : guessAnswer(r, q);

    const task = (async () => {
      await this.sleep(delay);
      if (this.stopped()) return;
      if (willDrop) this.goOffline(); // the tap happens while the phone has no network
      const reactionMs = Date.now() - appearedAt;
      // Monotonic time the question was on this screen before the tap (what a phone can measure).
      const clientElapsedMs = reactionMs;
      const submit = (isDouble: boolean) => this.submit(token, q.idx, payload, reactionMs, clientElapsedMs, late, isDouble);
      if (double) await Promise.all([submit(false), submit(true)]);
      else await submit(false);
    })();
    pending.push(task);
    if (willClose) {
      await task;
      await this.closeTab();
    }
  }

  private async submit(token: string, idx: number, payload: AnswerPayload, reactionMs: number, clientElapsedMs: number, intendedLate: boolean, double: boolean): Promise<void> {
    const requestId = `${this.o.deviceId}:${idx}:${++this.seq}`;
    const clientTs = this.clientNow();
    const sentAt = Date.now();
    // Same requestId for every retry: the server must store at most one answer.
    for (let attempt = 0; attempt < 200 && !this.stopped(); attempt++) {
      try {
        const res = await this.net(() => this.o.transport.answer(token, { idx, payload, requestId, clientTs, clientElapsedMs }));
        this.stats.answers.push({ idx, requestId, status: res.status, reason: res.reason, reactionMs, clientTs, sentAt, intendedLate, double, attempts: attempt + 1 });
        return;
      } catch (e) {
        if (!(e instanceof NetworkError)) throw e;
        await this.sleep(Math.min(this.pollMs, 1000));
      }
    }
    this.stats.answers.push({ idx, requestId, status: "gave_up", reactionMs, clientTs, sentAt, intendedLate, double, attempts: 200 });
  }
}
