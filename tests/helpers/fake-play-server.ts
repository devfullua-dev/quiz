import { evaluate, type QuestionDef } from "../../src/lib/domain/questions";
import type { AnswerRequest, AnswerResult, JoinRequest, JoinResult, Phase, PlayerView, PlayTransport } from "../../src/sim/contract";

/**
 * In-memory implementation of the participant API contract, used to test the bot simulator
 * in isolation. It enforces the server-side rules the bots must cope with: unique names,
 * one answer per question (idempotent by requestId), server-measured deadlines.
 */
interface P {
  id: number;
  name: string;
  deviceId: string;
  score: number;
}
export interface StoredAnswer {
  playerId: number;
  idx: number;
  requestId: string;
  clientTs: number;
  receivedAt: number;
  elapsedMs: number;
  correct: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FakePlayServer implements PlayTransport {
  readonly players = new Map<string, P>();
  readonly answers = new Map<string, StoredAnswer>();
  readonly views = new Map<string, number>();
  readonly calls = { join: 0, state: 0, answer: 0 };
  private names = new Set<string>();
  private phase: Phase = "lobby";
  private idx = -1;
  private deadline = 0;
  private version = 0;
  private nextId = 1;

  constructor(
    readonly code: string,
    private readonly questions: QuestionDef[],
    private readonly questionMs: number,
    private readonly latencyMs = 2,
  ) {}

  async join(req: JoinRequest): Promise<JoinResult> {
    this.calls.join++;
    await sleep(this.latencyMs);
    if (req.code !== this.code) return { ok: false, error: "not_found" };
    const key = req.name.trim().toLowerCase();
    if (this.names.has(key)) return { ok: false, error: "name_taken" };
    this.names.add(key);
    const p: P = { id: this.nextId++, name: req.name.trim(), deviceId: req.deviceId, score: 0 };
    const token = `tok-${p.id}`;
    this.players.set(token, p);
    return { ok: true, playerId: p.id, token, name: p.name };
  }

  async state(token: string): Promise<PlayerView> {
    this.calls.state++;
    await sleep(this.latencyMs);
    const p = this.players.get(token);
    if (!p) throw new Error("bad token");
    const q = this.idx >= 0 ? this.questions[this.idx] : undefined;
    const running = this.phase === "question" && q !== undefined;
    if (running) {
      const k = `${p.id}:${this.idx}`;
      if (!this.views.has(k)) this.views.set(k, Date.now());
    }
    return {
      version: this.version,
      phase: this.phase,
      playerName: p.name,
      result: null,
      joinOpen: true,
      questionCount: this.questions.length,
      question: running ? { idx: this.idx, kind: q.kind, text: q.text, options: q.options, timeLimitSec: this.questionMs / 1000, imageUrl: null } : null,
      remainingMs: running ? Math.max(0, this.deadline - Date.now()) : null,
      answered: this.answers.has(`${p.id}:${this.idx}`),
      score: p.score,
    };
  }

  async answer(token: string, req: AnswerRequest): Promise<AnswerResult> {
    this.calls.answer++;
    await sleep(this.latencyMs);
    const now = Date.now();
    const p = this.players.get(token);
    if (!p) return { status: "rejected", reason: "invalid" };
    const k = `${p.id}:${req.idx}`;
    const existing = this.answers.get(k);
    if (existing) return existing.requestId === req.requestId ? { status: "accepted" } : { status: "duplicate" };
    if (req.idx !== this.idx) return { status: "rejected", reason: "not_current" };
    if (this.phase !== "question" || now > this.deadline) return { status: "rejected", reason: "too_late" };
    const q = this.questions[req.idx] as QuestionDef;
    const ev = evaluate(q, req.payload);
    const shown = this.views.get(k) ?? now;
    this.answers.set(k, { playerId: p.id, idx: req.idx, requestId: req.requestId, clientTs: req.clientTs, receivedAt: now, elapsedMs: now - shown, correct: ev.correct });
    if (ev.correct) p.score += 500;
    return { status: "accepted" };
  }

  /** Host side: run all questions, then finish. */
  async play(revealMs: number): Promise<void> {
    for (let i = 0; i < this.questions.length; i++) {
      this.idx = i;
      this.phase = "question";
      this.deadline = Date.now() + this.questionMs;
      this.version++;
      await sleep(this.questionMs);
      this.phase = "reveal";
      this.version++;
      await sleep(revealMs);
    }
    this.phase = "finished";
    this.version++;
  }
}
