import type { AnswerPayload, QuestionKind } from "../lib/domain/questions";

/**
 * Participant API contract — the SAME server entry points the phone page (/play) uses.
 * The bot simulator speaks only this contract; the server side is implemented in Task 3:
 *
 *   POST /api/play/join    { code, name, deviceId }                 -> JoinResult
 *   GET  /api/play/state   Authorization: Bearer <token>            -> PlayerView
 *   POST /api/play/answer  { idx, payload, requestId, clientTs }    -> AnswerResult
 *
 * Time trust boundary: the client never tells the server "how fast" it was. `clientTs` is sent
 * for diagnostics only (logged to detect clock skew); the server measures elapsed time itself
 * from the moment it delivered the question to this participant. The client counts down with
 * `remainingMs` (server-relative), never with its own wall clock.
 */
export type Phase = "lobby" | "question" | "reveal" | "paused" | "finished" | "kicked";

export interface JoinRequest {
  code: string;
  name: string;
  deviceId: string;
}

export type JoinError = "not_found" | "closed" | "name_taken" | "banned" | "rate_limited" | "invalid";

export type JoinResult = { ok: true; playerId: number; token: string; name: string } | { ok: false; error: JoinError; message?: string };

export interface PublicQuestion {
  idx: number;
  kind: QuestionKind;
  text: string;
  /** For `order` the items come in a shuffled display order; answers refer to these indexes. */
  options: string[];
  timeLimitSec: number;
  imageUrl: string | null;
}

export interface PlayerView {
  /** Monotonic state version of the game; changes on every transition. */
  version: number;
  phase: Phase;
  questionCount: number;
  question: PublicQuestion | null;
  /** Server-relative time left for the current question (null when not running). */
  remainingMs: number | null;
  /** Whether THIS participant already has an accepted answer for the current question. */
  answered: boolean;
  score: number;
}

export interface AnswerRequest {
  idx: number;
  payload: AnswerPayload;
  /** Idempotency key: a retry of the same request must not create a second answer. */
  requestId: string;
  /** Client wall clock (ms). Diagnostics only — never used for scoring or deadlines. */
  clientTs: number;
}

export type AnswerStatus = "accepted" | "duplicate" | "rejected";
export type RejectReason = "too_late" | "not_current" | "invalid" | "kicked" | "paused";

export interface AnswerResult {
  status: AnswerStatus;
  reason?: RejectReason;
}

/** Any transport (real HTTP or an in-memory fake) that implements the participant API. */
export interface PlayTransport {
  join(req: JoinRequest): Promise<JoinResult>;
  state(token: string): Promise<PlayerView>;
  answer(token: string, req: AnswerRequest): Promise<AnswerResult>;
}

/** Thrown by a transport when the request did not reach the server (offline, timeout, 5xx from LB). */
export class NetworkError extends Error {
  constructor(message = "network unavailable") {
    super(message);
    this.name = "NetworkError";
  }
}

export const PLAY_ROUTES = {
  join: "/api/play/join",
  state: "/api/play/state",
  answer: "/api/play/answer",
} as const;
