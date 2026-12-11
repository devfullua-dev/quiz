import { createHash, randomBytes } from "node:crypto";
import type { AnswerResult, JoinResult, PlayerView, PublicQuestion, QuestionResult } from "../../sim/contract";
import { publishGame } from "../bus";
import { db, isUniqueViolation } from "../db";
import { log } from "../log";
import { isLimited, recordFailure } from "../ratelimit";
import { cleanName, effectivePhase, judgeTime, nameKey, parsePayload, questionDue, revealAnswer, scoringStartMs, type GameStatus } from "./engine";
import { evaluate, type CorrectKey, type QuestionKind } from "./questions";
import { AUTO_FINISH_MS, autoFinish } from "./host";
import { score } from "./scoring";
import { standing } from "./standings";
import { endQuestionIfDue, scheduleAllAnsweredCheck } from "./timers";
import { recordView, viewWritten } from "./views";

/**
 * Participant side of a game: join by code + name, state polling, answers.
 * The participant token (random 256 bit) is stored on the phone; the DB keeps only its hash.
 */
export const JOIN_FAIL_LIMIT = 10;
export const JOIN_FAIL_WINDOW_SEC = 60;

export const hashToken = (t: string): string => createHash("sha256").update(t).digest("hex");
const newToken = (): string => randomBytes(32).toString("base64url");
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;

// ------------------------------------------------------------------ join

export async function joinGame(input: unknown, ctx: { nowMs: number; ip: string }): Promise<JoinResult> {
  const b = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const code = typeof b.code === "string" ? b.code.trim() : "";
  const deviceId = typeof b.deviceId === "string" ? b.deviceId : "";
  const name = typeof b.name === "string" ? cleanName(b.name) : null;
  if (!DEVICE_RE.test(deviceId)) return { ok: false, error: "invalid", message: "Некоректний пристрій" };
  if (!/^\d{6}$/.test(code)) return { ok: false, error: "invalid", message: "Код гри — 6 цифр" };
  if (!name) return { ok: false, error: "invalid", message: "Ім'я: від 1 до 32 символів" };

  // Brute-force protection: too many wrong codes from this address or this phone -> pause.
  const keys = [`join:ip:${ctx.ip}`, `join:dev:${deviceId}`];
  if (await isLimited(keys, JOIN_FAIL_LIMIT)) {
    log.warn("join.rate_limited", { ip: ctx.ip, device: deviceId });
    return { ok: false, error: "rate_limited", message: "Забагато невдалих спроб. Зачекайте хвилину." };
  }

  const rows = await db.read<{ id: number; join_open: boolean; banned: boolean; pid: number | null; pname: string | null; kicked: boolean | null }>(
    "play.join_lookup",
    `SELECT g.id, g.join_open,
            EXISTS (SELECT 1 FROM game_bans b WHERE b.game_id = g.id AND b.device_id = $2) AS banned,
            p.id AS pid, p.name AS pname, p.kicked_at IS NOT NULL AS kicked
     FROM games g LEFT JOIN players p ON p.game_id = g.id AND p.device_id = $2
     WHERE g.code = $1 AND g.status <> 'finished'`,
    [code, deviceId],
  );
  const g = rows[0];
  if (!g) {
    const n = await Promise.all(keys.map((k) => recordFailure(k, JOIN_FAIL_WINDOW_SEC)));
    log.warn("join.code_not_found", { ip: ctx.ip, device: deviceId, failures: Math.max(...n) });
    return { ok: false, error: "not_found", message: "Активної гри з таким кодом немає" };
  }
  if (g.banned || g.kicked) {
    log.warn("join.banned", { game: g.id, device: deviceId });
    return { ok: false, error: "banned", message: "Ведучий видалив вас із цієї гри" };
  }
  const token = newToken();
  if (g.pid !== null) {
    // The same phone comes back (closed tab, cleared page): resume as the same participant.
    await db.write("play.join_resume", "UPDATE players SET token_hash = $2, last_seen_at = to_timestamp($3 / 1000.0) WHERE id = $1", [g.pid, hashToken(token), ctx.nowMs]);
    log.info("join.resumed", { game: g.id, player: g.pid });
    return { ok: true, playerId: g.pid, token, name: g.pname as string };
  }
  if (!g.join_open) return { ok: false, error: "closed", message: "Вхід до гри закрито ведучим" };
  try {
    const ins = await db.write<{ id: number }>(
      "play.join_insert",
      `INSERT INTO players (game_id, name, name_key, device_id, token_hash, joined_at, last_seen_at)
       SELECT $1, $2, $3, $4, $5, to_timestamp($6 / 1000.0), to_timestamp($6 / 1000.0)
       FROM games WHERE id = $1 AND join_open AND status <> 'finished'
       RETURNING id`,
      [g.id, name, nameKey(name), deviceId, hashToken(token), ctx.nowMs],
    );
    const id = ins[0]?.id;
    if (id === undefined) return { ok: false, error: "closed", message: "Вхід до гри закрито ведучим" };
    log.info("join.ok", { game: g.id, player: id });
    publishGame(g.id, "activity");
    return { ok: true, playerId: id, token, name };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // Either this phone joined concurrently from another tab (resume) or the name is taken.
    const again = await db.read<{ id: number; name: string }>("play.join_recheck", "SELECT id, name FROM players WHERE game_id = $1 AND device_id = $2 AND kicked_at IS NULL", [g.id, deviceId]);
    const mine = again[0];
    if (mine) {
      await db.write("play.join_resume", "UPDATE players SET token_hash = $2 WHERE id = $1", [mine.id, hashToken(token)]);
      return { ok: true, playerId: mine.id, token, name: mine.name };
    }
    log.info("join.name_taken", { game: g.id });
    return { ok: false, error: "name_taken", message: "Це ім'я вже зайняте — оберіть інше" };
  }
}

// ------------------------------------------------------------------ state

interface StateRow {
  pid: number;
  pname: string;
  pscore: number;
  kicked: boolean;
  game_id: number;
  status: GameStatus;
  join_open: boolean;
  current_idx: number;
  question_count: number;
  state_version: string;
  deadline_ms: string | null;
  started_ms: string | null;
  kind: QuestionKind | null;
  text: string | null;
  options: string[] | null;
  correct: CorrectKey | null;
  time_limit_sec: number | null;
  image_url: string | null;
  viewed: boolean;
  a_points: number | null;
  a_correct: boolean | null;
  last_action_ms: string;
}

const STATE_SQL = `
SELECT p.id AS pid, p.name AS pname, p.score AS pscore, p.kicked_at IS NOT NULL AS kicked,
       g.id AS game_id, g.status, g.join_open, g.current_idx, g.question_count, g.state_version::text,
       (extract(epoch FROM g.question_deadline_at) * 1000)::bigint::text AS deadline_ms,
       (extract(epoch FROM g.question_started_at) * 1000)::bigint::text AS started_ms,
       (extract(epoch FROM g.last_host_action_at) * 1000)::bigint::text AS last_action_ms,
       gq.kind, gq.text, gq.options, gq.correct, gq.time_limit_sec, gq.image_url,
       v.player_id IS NOT NULL AS viewed, a.points AS a_points, a.is_correct AS a_correct
FROM players p
JOIN games g ON g.id = p.game_id
LEFT JOIN game_questions gq ON gq.game_id = g.id AND gq.idx = g.current_idx
LEFT JOIN question_views v ON v.player_id = p.id AND v.idx = g.current_idx
LEFT JOIN answers a ON a.player_id = p.id AND a.idx = g.current_idx
WHERE p.token_hash = $1`;

/**
 * null = unknown token (the phone must join again).
 *
 * This is the read 1 500 phones make after every signal, so it touches only this participant's
 * rows: no count over the game. "Everyone answered" is detected after each answer and by the worker;
 * here only the time-based end is written if it is due (shared per game on this instance).
 */
export async function playerState(token: string, nowMs: number): Promise<PlayerView | null> {
  const read = async () => (await db.read<StateRow>("play.state", STATE_SQL, [hashToken(token)]))[0];
  let r = await read();
  if (!r) return null;
  if (r.status !== "finished" && nowMs - Number(r.last_action_ms) > AUTO_FINISH_MS && (await autoFinish(r.game_id, nowMs))) {
    r = (await read()) ?? r;
  }
  const due = questionDue({ status: r.status, deadlineMs: r.deadline_ms === null ? null : Number(r.deadline_ms), answered: 0, activePlayers: 0 }, nowMs);
  // Re-read even if another reader/instance/the worker wrote the end first: our row is stale then too.
  if (due) {
    await endQuestionIfDue(r.game_id, nowMs);
    r = (await read()) ?? r;
  }
  const base = { version: Number(r.state_version), playerName: r.pname, questionCount: r.question_count, joinOpen: r.join_open };
  if (r.kicked) {
    return { ...base, phase: "kicked", question: null, remainingMs: null, answered: false, score: 0, result: null };
  }
  const deadlineMs = r.deadline_ms === null ? null : Number(r.deadline_ms);
  const phase = effectivePhase({ status: r.status, deadlineMs, answered: 0, activePlayers: 0 }, nowMs);
  const answered = r.a_points !== null;
  const question: PublicQuestion | null =
    r.kind !== null && phase !== "lobby"
      ? { idx: r.current_idx, kind: r.kind, text: r.text ?? "", options: r.options ?? [], timeLimitSec: r.time_limit_sec ?? 0, imageUrl: r.image_url }
      : null;

  if (phase === "question" && question && !r.viewed) {
    // First delivery of this question to this participant (not pushed over SSE): "shown at" is the
    // server clock at the request's arrival; written in the background, in a batch.
    recordView(r.game_id, r.pid, hashToken(token), r.current_idx, nowMs);
  }

  const revealed = phase === "reveal" || (phase === "finished" && r.current_idx >= 0);
  // While a question runs, the score must not hint whether the current answer was correct.
  const visibleScore = !revealed && answered ? r.pscore - (r.a_points ?? 0) : r.pscore;
  let result: QuestionResult | null = null;
  if (revealed && r.correct !== null) {
    const place = await standing(r.game_id, r.current_idx, Number(r.state_version), r.pscore);
    result = {
      idx: r.current_idx,
      answered,
      correct: r.a_correct === true,
      points: r.a_points ?? 0,
      score: r.pscore,
      rank: place.rank,
      players: place.players,
      gapToNext: place.gap,
      correctAnswer: revealAnswer(r.correct),
    };
  }
  return {
    ...base,
    phase: phase === "closing" ? "question" : phase,
    question: phase === "question" || phase === "closing" || revealed ? question : null,
    remainingMs: phase === "question" && deadlineMs !== null ? Math.max(0, deadlineMs - nowMs) : phase === "closing" ? 0 : null,
    answered,
    score: visibleScore,
    result,
  };
}

// ------------------------------------------------------------------ answer

interface AnswerRow {
  pid: number;
  kicked: boolean;
  game_id: number;
  status: GameStatus;
  current_idx: number;
  deadline_ms: string | null;
  started_ms: string | null;
  kind: QuestionKind | null;
  options: string[] | null;
  correct: CorrectKey | null;
  time_limit_sec: number | null;
  shown_ms: string | null;
  paused_ms: number | null;
  existing_request: string | null;
  has_existing: boolean;
  prev_correct: boolean | null;
  prev_streak: number | null;
}

const ANSWER_SQL = `
SELECT p.id AS pid, p.kicked_at IS NOT NULL AS kicked, g.id AS game_id, g.status, g.current_idx,
       (extract(epoch FROM g.question_deadline_at) * 1000)::bigint::text AS deadline_ms,
       (extract(epoch FROM g.question_started_at) * 1000)::bigint::text AS started_ms,
       gq.kind, gq.options, gq.correct, gq.time_limit_sec,
       (extract(epoch FROM v.shown_at) * 1000)::bigint::text AS shown_ms, v.paused_ms,
       a.request_id AS existing_request, a.id IS NOT NULL AS has_existing,
       pa.is_correct AS prev_correct, pa.streak AS prev_streak
FROM players p
JOIN games g ON g.id = p.game_id
LEFT JOIN game_questions gq ON gq.game_id = g.id AND gq.idx = $2
LEFT JOIN question_views v ON v.player_id = p.id AND v.idx = $2
LEFT JOIN answers a ON a.player_id = p.id AND a.idx = $2
LEFT JOIN answers pa ON pa.player_id = p.id AND pa.idx = $2 - 1
WHERE p.token_hash = $1
FOR UPDATE OF p`;

/**
 * Accept or reject one answer. The participant row is locked for the duration of the
 * transaction, so concurrent submissions from several tabs are serialised: exactly one is
 * stored (UNIQUE(player_id, idx) as a second line of defence) and a retry with the same
 * requestId gets the original "accepted" back. "accepted" is returned only after COMMIT.
 */
export async function submitAnswer(token: string, input: unknown, ctx: { nowMs: number }): Promise<AnswerResult | null> {
  const b = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const idx = b.idx;
  const requestId = typeof b.requestId === "string" && b.requestId.length > 0 && b.requestId.length <= 100 ? b.requestId : null;
  const clientTs = typeof b.clientTs === "number" && Number.isFinite(b.clientTs) ? Math.round(b.clientTs) : null;
  const clientElapsed = typeof b.clientElapsedMs === "number" && Number.isFinite(b.clientElapsedMs) ? Math.round(b.clientElapsedMs) : null;
  if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || !requestId) return { status: "rejected", reason: "invalid" };

  // The "shown at" write of this very question may still be in flight on this instance: wait for it,
  // or the answer would be timed from the question's start.
  await viewWritten(hashToken(token), idx);
  let accepted: { game: number; idx: number } | null = null;
  const out = await db.tx("play.answer", async (q): Promise<AnswerResult | null> => {
    const rows = await q.read<AnswerRow>("play.answer_lookup", ANSWER_SQL, [hashToken(token), idx]);
    const r = rows[0];
    if (!r) return null;
    const base = { game: r.game_id, player: r.pid, idx, requestId, skewMs: clientTs === null ? null : clientTs - ctx.nowMs };
    const reject = (reason: AnswerResult["reason"], note: string): AnswerResult => {
      log.info("answer.rejected", { ...base, reason, note, clientElapsedMs: clientElapsed });
      return { status: "rejected", reason };
    };
    if (r.has_existing) {
      if (r.existing_request === requestId) return { status: "accepted" }; // retry of the stored request
      log.info("answer.duplicate", base);
      return { status: "duplicate" };
    }
    if (r.kicked) return reject("kicked", "kicked");
    if (r.status === "paused") return reject("paused", "paused");
    if (r.status !== "question" || idx !== r.current_idx || r.kind === null || r.deadline_ms === null) {
      return reject(idx < r.current_idx || r.status === "finished" || r.status === "reveal" ? "too_late" : "not_current", `status=${r.status} current=${r.current_idx}`);
    }
    const deadlineMs = Number(r.deadline_ms);
    // Never seen the question (answering blind)? Their time starts at the question start.
    const startedMs = Number(r.started_ms);
    const shownMs = r.shown_ms !== null ? Number(r.shown_ms) : startedMs;
    // status is still 'question': results are not out. The phone's timer ran through pauses after delivery.
    const verdict = judgeTime({ receivedMs: ctx.nowMs, shownMs, deadlineMs, clientElapsedMs: clientElapsed, pausedMs: r.paused_ms ?? 0, revealed: false });
    if (!verdict.accept) return reject("too_late", verdict.note);
    const payload = parsePayload(r.kind, (r.options ?? []).length, b.payload);
    if (!payload) return reject("invalid", "malformed_payload");

    const ev = evaluate({ kind: r.kind, options: r.options ?? [], correct: r.correct as CorrectKey }, payload);
    const prevStreak = r.prev_correct === true ? (r.prev_streak ?? 0) : 0;
    // Speed: from the delivery, but no later than DELIVERY_ALLOWANCE_MS after the question started for
    // everyone — reading the question elsewhere (big screen) and fetching it late buys nothing more.
    const elapsedMs = Math.max(0, ctx.nowMs - scoringStartMs(shownMs, startedMs));
    const s = score({ correct: ev.correct, closeness: ev.closeness, elapsedMs, limitMs: (r.time_limit_sec ?? 0) * 1000, prevStreak });
    // The lookup above saw the question open, but a host step (close / pause / finish) may have
    // committed since (the storage write delay alone is 250 ms). The insert re-checks the game row
    // under FOR SHARE in the same statement: a step that committed first wins and the answer is
    // refused; a step that comes later waits for this commit. So no answer is ever stored after
    // the results were shown. The share lock lives from this statement to COMMIT only.
    const saved = await q.write<{ status: GameStatus; current_idx: number; score: number | null }>(
      "play.answer_insert",
      `WITH gate AS (
         SELECT status, current_idx FROM games WHERE id = $1 FOR SHARE
       ), a AS (
         INSERT INTO answers (game_id, player_id, idx, payload, is_correct, points, streak, shown_at, received_at, elapsed_ms, client_ts, client_elapsed_ms, request_id, accept_note)
         SELECT $1, $2, $3, $4::jsonb, $5, $6, $7, to_timestamp($8 / 1000.0), to_timestamp($9 / 1000.0), $10, $11, $12, $13, $14
         FROM gate WHERE gate.status = 'question' AND gate.current_idx = $3
         ON CONFLICT (player_id, idx) DO NOTHING
         RETURNING points, streak, is_correct
       ), u AS (
         UPDATE players p SET score = p.score + a.points, streak = a.streak, correct_count = p.correct_count + a.is_correct::int,
                              last_seen_at = to_timestamp($9 / 1000.0)
         FROM a WHERE p.id = $2 RETURNING p.score
       )
       SELECT gate.status, gate.current_idx, (SELECT score FROM u) AS score FROM gate`,
      [r.game_id, r.pid, idx, JSON.stringify(payload), ev.correct, s.points, s.streak, shownMs, ctx.nowMs, elapsedMs, clientTs, clientElapsed, requestId, verdict.note],
    );
    const g = saved[0];
    if (g && (g.status !== "question" || g.current_idx !== idx)) {
      return reject(g.status === "paused" ? "paused" : "too_late", `changed_during_answer status=${g.status} current=${g.current_idx}`);
    }
    if (!g || g.score === null) return { status: "duplicate" };
    log.info("answer.accepted", { ...base, note: verdict.note, elapsedMs, clientElapsedMs: clientElapsed, points: s.points, streak: s.streak });
    accepted = { game: r.game_id, idx };
    return { status: "accepted" };
  });
  // After COMMIT: tell the host and the screen, and end the question if this was the last answer.
  const done = accepted as { game: number; idx: number } | null;
  if (done) {
    publishGame(done.game, "activity");
    void scheduleAllAnsweredCheck(done.game, done.idx);
  }
  return out;
}

/** The game a participant token belongs to (for the live connection). */
export async function playerGame(token: string): Promise<{ gameId: number; playerId: number } | null> {
  const rows = await db.read<{ game_id: number; id: number }>("play.token_game", "SELECT game_id, id FROM players WHERE token_hash = $1", [hashToken(token)]);
  const r = rows[0];
  return r ? { gameId: r.game_id, playerId: r.id } : null;
}
