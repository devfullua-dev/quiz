import type { AnswerPayload, CorrectKey, QuestionKind } from "./questions";

/**
 * Pure game rules (no I/O): phases, the time trust boundary, names, answer payloads.
 *
 * TIME: every instant used for a decision is the SERVER's clock at the moment the request
 * arrived (`Date.now()` before any storage access, so the artificial storage latency never
 * eats into the participant's time). The phone's wall clock (`clientTs`) is only logged.
 */

/** Network allowance: an answer tapped in time may arrive up to this much after the deadline. */
export const ANSWER_GRACE_MS = 5_000;
/**
 * After deadline + grace no answer is accepted any more, but answers that ARRIVED in time may still
 * be in processing (storage latency, a queue). The end of the question is written only this much
 * later, and results are shown only once it is written, so the table never changes after it was shown.
 */
export const ANSWER_SETTLE_MS = 2_000;
/** Tolerance when comparing the phone's monotonic elapsed time with the server's view. */
export const ELAPSED_TOLERANCE_MS = 250;
/**
 * Speed points count from the moment the question reached this participant, but from no later than
 * this much after the question started for the room. The question is public from its start (big
 * screen, other phones), so a participant who requests it late — e.g. after reading it on
 * /api/screen — gains at most this much, and a slow delivery costs at most this much.
 */
export const DELIVERY_ALLOWANCE_MS = 1_500;

/** The instant speed points are measured from (server clock). */
export function scoringStartMs(shownMs: number, startedMs: number): number {
  return Math.min(shownMs, startedMs + DELIVERY_ALLOWANCE_MS);
}

export type GameStatus = "lobby" | "question" | "reveal" | "paused" | "finished";
/** `closing`: time is up, but answers still in flight (≤ grace) are accepted; keys stay hidden. */
export type EffectivePhase = "lobby" | "question" | "closing" | "reveal" | "paused" | "finished";

export interface PhaseInput {
  status: GameStatus;
  deadlineMs: number | null;
  answered: number;
  activePlayers: number;
}

/**
 * The visible phase. Results ("reveal") are shown ONLY once the end of the question is written
 * (status 'reveal', see `questionDue` and timers.ts): every answer that will ever count is stored by
 * then, so the table shown after a question is final. Until then a question past its deadline is
 * "closing" (time is up on every screen, no key, no scores).
 */
export function effectivePhase(g: PhaseInput, nowMs: number): EffectivePhase {
  if (g.status !== "question") return g.status;
  if (g.deadlineMs === null || nowMs <= g.deadlineMs) return "question";
  return "closing";
}

/**
 * Should the end of the running question be written now? Every active participant has answered
 * (no further answer is possible), or deadline + grace + settle has passed. Whoever sees it first
 * (a read of the game, the worker, the last answer) writes it with a conditional UPDATE: once.
 */
export function questionDue(g: PhaseInput, nowMs: number): boolean {
  if (g.status !== "question") return false;
  if (g.activePlayers > 0 && g.answered >= g.activePlayers) return true;
  return g.deadlineMs !== null && nowMs > g.deadlineMs + ANSWER_GRACE_MS + ANSWER_SETTLE_MS;
}

export type TimeVerdict =
  | { accept: true; note: "in_time" | "grace" }
  | { accept: false; note: "after_grace" | "tapped_after_deadline" | "no_elapsed_claim" | "implausible_elapsed" | "revealed" };

/**
 * Time trust boundary for one answer.
 *  - arrived by the deadline (server clock)                      -> accept;
 *  - arrived within the 5 s grace window                         -> accept only if the phone's
 *    MONOTONIC timer (immune to wall-clock skew) shows the tap happened before the deadline, and
 *    that claim is physically possible (not negative, not longer than really passed since the
 *    first delivery);
 *  - arrived later than deadline + 5 s                           -> reject, whatever the phone says
 *    (a phone whose clock lags cannot stretch the window);
 *  - correct answers already revealed (everyone answered)        -> reject.
 *
 * Everything is in WALL time. The phone's timer starts when ITS tab shows the question: at the first
 * delivery, or later if the tab was reloaded (performance.now() restarts; a reload after a pause has
 * not run through that pause). The server does not know which, so it takes the earliest possible
 * start, the first delivery: the tap was then at or after firstDelivery + claim, and an honest tap
 * before the deadline always passes. A lie can win at most the 5 s window, never speed points
 * (those are timed by the server).
 */
export function judgeTime(i: {
  receivedMs: number;
  /** First delivery to this participant, in GAME time (shifted forward by every pause after it). */
  shownMs: number;
  /** Wall-clock deadline (a resume moves it by the pause). */
  deadlineMs: number;
  /** Phone's monotonic time from its tab showing the question to the tap (runs through a pause). */
  clientElapsedMs: number | null;
  /** Total pause after the first delivery: shownMs - pausedMs is that delivery in wall time. */
  pausedMs?: number;
  revealed: boolean;
}): TimeVerdict {
  if (i.revealed) return { accept: false, note: "revealed" };
  if (i.receivedMs <= i.deadlineMs) return { accept: true, note: "in_time" };
  if (i.receivedMs > i.deadlineMs + ANSWER_GRACE_MS) return { accept: false, note: "after_grace" };
  if (i.clientElapsedMs === null) return { accept: false, note: "no_elapsed_claim" };
  const firstShownWallMs = i.shownMs - (i.pausedMs ?? 0);
  const sinceFirstDelivery = i.receivedMs - firstShownWallMs;
  if (i.clientElapsedMs < 0 || i.clientElapsedMs > sinceFirstDelivery + ELAPSED_TOLERANCE_MS) {
    return { accept: false, note: "implausible_elapsed" };
  }
  if (firstShownWallMs + i.clientElapsedMs > i.deadlineMs) return { accept: false, note: "tapped_after_deadline" };
  return { accept: true, note: "grace" };
}

// ------------------------------------------------------------------ names

export const NAME_MAX = 32;
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\ufeff]/g;

/** Display name: trimmed, inner whitespace collapsed, no control characters. */
export function cleanName(raw: string): string | null {
  // control characters, zero-width and bidi marks, line/paragraph separators, BOM
  const s = raw.normalize("NFKC").replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
  if (s.length < 1 || s.length > NAME_MAX) return null;
  return s;
}

/** Uniqueness key: "Оля", " оля ", "ОЛЯ" are the same participant name. */
export function nameKey(clean: string): string {
  return clean.toLocaleLowerCase("uk");
}

// ------------------------------------------------------------------ payloads

/** Strict parsing of an answer for a given question kind; null = malformed. */
export function parsePayload(kind: QuestionKind, optionCount: number, raw: unknown): AnswerPayload | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (kind === "number") {
    return o.kind === "number" && typeof o.value === "number" && Number.isFinite(o.value) && Math.abs(o.value) < 1e12 ? { kind: "number", value: o.value } : null;
  }
  if (o.kind !== "choice" || !Array.isArray(o.indexes)) return null;
  const idx = o.indexes;
  if (!idx.every((i) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < optionCount)) return null;
  const nums = idx as number[];
  if (new Set(nums).size !== nums.length) return null;
  if (kind === "single" && nums.length !== 1) return null;
  if (kind === "multi" && nums.length < 1) return null;
  if (kind === "order" && nums.length !== optionCount) return null;
  return { kind: "choice", indexes: nums };
}

/** Correct answer as shown after the question (indexes refer to the displayed options). */
export type RevealedAnswer = { kind: "choice"; indexes: number[] } | { kind: "number"; value: number; tolerance: number };

export function revealAnswer(correct: CorrectKey): RevealedAnswer {
  return Array.isArray(correct) ? { kind: "choice", indexes: correct } : { kind: "number", value: correct.value, tolerance: correct.tolerance };
}
