import { publishGame } from "../bus";
import { db, type Q } from "../db";
import { log } from "../log";
import type { HostSession } from "../session";
import { effectivePhase, questionDue, revealAnswer, type EffectivePhase, type GameStatus, type RevealedAnswer } from "./engine";
import { endQuestionIfDue } from "./timers";
import type { CorrectKey, QuestionKind } from "./questions";

/**
 * Host side of a game.
 *
 * STATE MACHINE: a step is allowed only from the phases listed in ALLOWED. Every step is applied
 * with compare-and-set on `state_version` (a double click or a stale tab cannot apply it twice or
 * out of order) and only by the current CONTROLLER (one console at a time holds the lease; another
 * device can take it over explicitly). Every step also refreshes `last_host_action_at`: a game
 * without host actions for 10 minutes is finished automatically.
 */
export type HostStep = "start" | "pause" | "resume" | "close" | "next" | "finish";

export const ALLOWED: Record<EffectivePhase, readonly HostStep[]> = {
  lobby: ["start", "finish"],
  question: ["pause", "close", "finish"],
  closing: ["close", "finish"],
  reveal: ["next", "finish"],
  paused: ["resume", "finish"],
  finished: [],
};

export const allowedSteps = (p: EffectivePhase): readonly HostStep[] => ALLOWED[p];

/** A console that stops polling loses the lease after this long (another device can then take it). */
export const LEASE_MS = 15_000;
/** The holder's lease is renewed at most this often (a write per poll would be wasteful). */
export const LEASE_RENEW_MS = 5_000;
export const AUTO_FINISH_MS = 10 * 60_000;

export interface HostPlayer {
  id: number;
  name: string;
  score: number;
  kicked: boolean;
  answered: boolean;
}

export interface HostGameView {
  id: number;
  code: string;
  title: string;
  quizId: number | null;
  status: GameStatus;
  phase: EffectivePhase;
  joinOpen: boolean;
  version: number;
  currentIdx: number;
  questionCount: number;
  remainingMs: number | null;
  pausedRemainingMs: number | null;
  answered: number;
  activePlayers: number;
  question: { idx: number; kind: QuestionKind; text: string; options: string[]; timeLimitSec: number; imageUrl: string | null } | null;
  /** Only after the question has ended. */
  correctAnswer: RevealedAnswer | null;
  players: HostPlayer[];
  /** "you": this console controls the game; "other": another device does; "none": free. */
  controller: "you" | "other" | "none";
  allowed: HostStep[];
  finishReason: string | null;
  /** ms until automatic finish for inactivity (null when finished). */
  autoFinishInMs: number | null;
}

interface Row {
  id: number;
  code: string;
  title: string;
  quiz_id: number | null;
  status: GameStatus;
  join_open: boolean;
  state_version: string;
  current_idx: number;
  question_count: number;
  deadline_ms: string | null;
  paused_remaining_ms: number | null;
  controller_id: string | null;
  controller_seen_ms: string | null;
  last_action_ms: string;
  finish_reason: string | null;
  kind: QuestionKind | null;
  text: string | null;
  options: string[] | null;
  correct: CorrectKey | null;
  time_limit_sec: number | null;
  image_url: string | null;
  players: HostPlayer[] | null;
}

const ms = (col: string, as: string) => `(extract(epoch FROM ${col}) * 1000)::bigint::text AS ${as}`;

async function readGame(s: HostSession, gameId: number): Promise<Row | null> {
  const rows = await db.read<Row>(
    "host.state",
    `SELECT g.id, g.code, g.title, g.quiz_id, g.status, g.join_open, g.state_version::text, g.current_idx, g.question_count,
            ${ms("g.question_deadline_at", "deadline_ms")}, g.paused_remaining_ms, g.controller_id,
            ${ms("g.controller_seen_at", "controller_seen_ms")}, ${ms("g.last_host_action_at", "last_action_ms")}, g.finish_reason,
            gq.kind, gq.text, gq.options, gq.correct, gq.time_limit_sec, gq.image_url,
            (SELECT json_agg(json_build_object('id', p.id, 'name', p.name, 'score', p.score, 'kicked', p.kicked_at IS NOT NULL,
                     'answered', EXISTS (SELECT 1 FROM answers a WHERE a.player_id = p.id AND a.idx = g.current_idx))
                     ORDER BY p.kicked_at IS NOT NULL, p.score DESC, p.joined_at)
               FROM players p WHERE p.game_id = g.id) AS players
     FROM games g LEFT JOIN game_questions gq ON gq.game_id = g.id AND gq.idx = g.current_idx
     WHERE g.id = $1 AND g.host_id = $2`,
    [gameId, s.hostId],
  );
  return rows[0] ?? null;
}

function toView(r: Row, nowMs: number, controllerId: string | null): HostGameView {
  const players = r.players ?? [];
  const active = players.filter((p) => !p.kicked);
  const answered = active.filter((p) => p.answered).length;
  const deadlineMs = r.deadline_ms === null ? null : Number(r.deadline_ms);
  const phase = effectivePhase({ status: r.status, deadlineMs, answered, activePlayers: active.length }, nowMs);
  const leaseLive = r.controller_id !== null && r.controller_seen_ms !== null && nowMs - Number(r.controller_seen_ms) < LEASE_MS;
  const controller = r.controller_id !== null && r.controller_id === controllerId ? "you" : leaseLive ? "other" : "none";
  return {
    id: r.id,
    code: r.code,
    title: r.title,
    quizId: r.quiz_id,
    status: r.status,
    phase,
    joinOpen: r.join_open,
    version: Number(r.state_version),
    currentIdx: r.current_idx,
    questionCount: r.question_count,
    remainingMs: phase === "question" && deadlineMs !== null ? Math.max(0, deadlineMs - nowMs) : null,
    pausedRemainingMs: phase === "paused" ? r.paused_remaining_ms : null,
    answered,
    activePlayers: active.length,
    question: r.kind !== null ? { idx: r.current_idx, kind: r.kind, text: r.text ?? "", options: r.options ?? [], timeLimitSec: r.time_limit_sec ?? 0, imageUrl: r.image_url } : null,
    correctAnswer: (phase === "reveal" || phase === "finished") && r.correct !== null ? revealAnswer(r.correct) : null,
    players,
    controller,
    allowed: [...ALLOWED[phase]],
    finishReason: r.finish_reason,
    autoFinishInMs: phase === "finished" ? null : Math.max(0, Number(r.last_action_ms) + AUTO_FINISH_MS - nowMs),
  };
}

/**
 * Host's view. With a `controllerId` this is also the console's heartbeat: a free (or expired)
 * lease is taken, the holder's lease is renewed every few seconds. Never takes a live lease away.
 */
export async function hostGameState(s: HostSession, gameId: number, nowMs: number, controllerId: string | null = null): Promise<HostGameView | null> {
  const r = await load(s, gameId, nowMs);
  if (!r) return null;
  let view = toView(r, nowMs, controllerId);
  if (controllerId && view.phase !== "finished") {
    const stale = r.controller_seen_ms === null || nowMs - Number(r.controller_seen_ms) > LEASE_RENEW_MS;
    if (view.controller === "none" || (view.controller === "you" && stale)) {
      const got = await claimLease(s, gameId, controllerId, false, nowMs);
      if (got) view = { ...view, controller: "you" };
    }
  }
  return view;
}

/**
 * Current row; finishes the game first if the host has been inactive for too long, and writes the
 * end of the question if it is due (everyone answered, or deadline + grace + settle passed).
 */
async function load(s: HostSession, gameId: number, nowMs: number): Promise<Row | null> {
  let r = await readGame(s, gameId);
  if (r && r.status !== "finished" && nowMs - Number(r.last_action_ms) > AUTO_FINISH_MS) {
    await autoFinish(gameId, nowMs);
    r = (await readGame(s, gameId)) ?? r;
  }
  if (r && r.status === "question") {
    const active = (r.players ?? []).filter((p) => !p.kicked);
    const due = questionDue({ status: r.status, deadlineMs: r.deadline_ms === null ? null : Number(r.deadline_ms), answered: active.filter((p) => p.answered).length, activePlayers: active.length }, nowMs);
    if (due) {
      await endQuestionIfDue(gameId, nowMs); // whoever wrote it, our row is stale now
      r = (await readGame(s, gameId)) ?? r;
    }
  }
  return r;
}

async function claimLease(s: HostSession, gameId: number, controllerId: string, force: boolean, nowMs: number): Promise<boolean> {
  const rows = await db.write<{ prev: string | null }>(
    "host.lease",
    `UPDATE games g SET controller_id = $3, controller_seen_at = to_timestamp($4 / 1000.0)
     FROM (SELECT id, controller_id AS prev FROM games WHERE id = $1 FOR UPDATE) old
     WHERE g.id = old.id AND g.host_id = $2 AND g.status <> 'finished'
       AND ($5 OR g.controller_id IS NULL OR g.controller_id = $3 OR g.controller_seen_at < to_timestamp(($4::bigint - $6::bigint) / 1000.0))
     RETURNING old.prev`,
    [gameId, s.hostId, controllerId, nowMs, force, LEASE_MS],
  );
  const row = rows[0];
  if (!row) return false;
  if (row.prev !== controllerId) log.info("game.controller", { host: s.hostId, sid: s.sid, game: gameId, takeover: row.prev !== null, forced: force });
  return true;
}

/** "Take control here": explicit takeover of the console from another device. */
export async function takeControl(s: HostSession, gameId: number, controllerId: string, nowMs: number): Promise<StepResult> {
  const ok = await claimLease(s, gameId, controllerId, true, nowMs);
  if (!ok) return denied(s, gameId, "take_control", "not_found");
  publishGame(gameId, "activity"); // the previous console learns at once that it lost control
  const r = await readGame(s, gameId);
  return { ok: true, version: Number(r?.state_version ?? 0) };
}

export type StepResult = { ok: true; version: number } | { ok: false; reason: "not_found" | "not_allowed" | "stale" | "not_controller" };

function denied(s: HostSession, gameId: number, step: string, reason: "not_found" | "not_allowed" | "stale" | "not_controller", extra: Record<string, unknown> = {}): StepResult {
  log.warn("game.step_rejected", { host: s.hostId, sid: s.sid, game: gameId, step, reason, ...extra });
  return { ok: false, reason };
}

/** Phase a successful step leads to (for the step log). */
const STEP_TARGET: Record<HostStep, EffectivePhase> = { start: "question", next: "question", pause: "paused", resume: "question", close: "reveal", finish: "finished" };

/** SQL fragments; `c` / `t` are the parameter numbers of the controller id and of "now" (ms). */
const control = (c: number) => `controller_id = $${c}`;
const touch = (t: number) => `state_version = state_version + 1, last_host_action_at = to_timestamp($${t} / 1000.0), controller_seen_at = to_timestamp($${t} / 1000.0)`;
const CONTROL = control(4);
const TOUCH = touch(5);

/**
 * Run one step of the state machine.
 *
 * The version can also move without a host step: the timer or the "everyone answered" check
 * materialises the end of a question (status 'reveal', state_version + 1). A step racing that
 * would be refused as stale although nothing the host saw has changed, so it is retried ONCE,
 * and only if the game is still on the same question and the step is still allowed there.
 * Every step changes the phase or the question, so a double click or a second console still
 * cannot apply a step twice: on the retry the step is no longer allowed or the question moved.
 */
export async function hostStep(s: HostSession, gameId: number, step: HostStep, nowMs: number, controllerId: string): Promise<StepResult> {
  const first = await tryStep(s, gameId, step, nowMs, controllerId, null);
  if (first.ok || first.reason !== "stale" || first.idx === undefined) return first;
  return tryStep(s, gameId, step, nowMs, controllerId, first.idx);
}

async function tryStep(
  s: HostSession,
  gameId: number,
  step: HostStep,
  nowMs: number,
  controllerId: string,
  retryOfIdx: number | null,
): Promise<StepResult & { idx?: number }> {
  const r = await load(s, gameId, nowMs);
  if (!r) return denied(s, gameId, step, "not_found");
  const view = toView(r, nowMs, controllerId);
  if (r.controller_id !== controllerId) return denied(s, gameId, step, "not_controller");
  if (retryOfIdx !== null && view.currentIdx !== retryOfIdx) return denied(s, gameId, step, "stale", { phase: view.phase });
  if (!ALLOWED[view.phase].includes(step)) return denied(s, gameId, step, "not_allowed", { phase: view.phase });

  const base = [gameId, s.hostId, view.version, controllerId, nowMs];
  let rows: { v: string }[];
  let target: HostStep = step;
  switch (step) {
    case "start":
    case "next":
      if (view.currentIdx + 1 >= view.questionCount) {
        target = "finish";
        rows = await finishSql(db, base, "completed");
      } else {
        rows = await db.write<{ v: string }>(
          "host.open_question",
          `WITH lim AS (SELECT time_limit_sec FROM game_questions WHERE game_id = $1 AND idx = $6),
           g AS (
             UPDATE games SET status = 'question', current_idx = $6,
                    question_started_at = to_timestamp($5 / 1000.0),
                    question_deadline_at = to_timestamp(($5 + (SELECT time_limit_sec FROM lim) * 1000) / 1000.0),
                    started_at = coalesce(started_at, to_timestamp($5 / 1000.0)), ${TOUCH}
             WHERE id = $1 AND host_id = $2 AND state_version = $3 AND ${CONTROL} RETURNING state_version
           ), prev AS (
             UPDATE game_questions SET ended_at = to_timestamp($5 / 1000.0) WHERE game_id = $1 AND idx = $6 - 1 AND ended_at IS NULL AND EXISTS (SELECT 1 FROM g)
           ), cur AS (
             UPDATE game_questions SET started_at = to_timestamp($5 / 1000.0), deadline_at = to_timestamp(($5 + time_limit_sec * 1000) / 1000.0)
             WHERE game_id = $1 AND idx = $6 AND EXISTS (SELECT 1 FROM g)
           )
           SELECT state_version::text AS v FROM g`,
          [...base, view.currentIdx + 1],
        );
      }
      break;
    case "pause": {
      const remaining = Math.max(1, view.remainingMs ?? 0);
      rows = await db.write<{ v: string }>(
        "host.pause",
        `UPDATE games SET status = 'paused', paused_from = 'question', paused_remaining_ms = $6, paused_at = to_timestamp($5 / 1000.0),
                question_deadline_at = NULL, ${TOUCH}
         WHERE id = $1 AND host_id = $2 AND state_version = $3 AND ${CONTROL} AND status = 'question' RETURNING state_version::text AS v`,
        [...base, remaining],
      );
      break;
    }
    case "resume":
      // The pause does not count against anyone: deadline = now + what was left, and every
      // "shown at" of this question moves forward by the pause length (speed points stay fair).
      rows = await db.write<{ v: string }>(
        "host.resume",
        `WITH p AS (
           SELECT current_idx, paused_remaining_ms, to_timestamp($5 / 1000.0) - paused_at AS pause_len
           FROM games WHERE id = $1 AND host_id = $2 AND state_version = $3 AND ${CONTROL} AND status = 'paused'
         ), g AS (
           UPDATE games SET status = 'question', paused_from = NULL, paused_at = NULL, paused_remaining_ms = NULL,
                  question_deadline_at = to_timestamp(($5 + (SELECT paused_remaining_ms FROM p)) / 1000.0),
                  question_started_at = question_started_at + (SELECT pause_len FROM p), ${TOUCH}
           WHERE id = $1 AND EXISTS (SELECT 1 FROM p) RETURNING state_version
         ), v AS (
           UPDATE question_views SET shown_at = shown_at + (SELECT pause_len FROM p),
                  paused_ms = paused_ms + (extract(epoch FROM (SELECT pause_len FROM p)) * 1000)::int
           WHERE game_id = $1 AND idx = (SELECT current_idx FROM p) AND EXISTS (SELECT 1 FROM g)
         ), q AS (
           UPDATE game_questions SET deadline_at = to_timestamp(($5 + (SELECT paused_remaining_ms FROM p)) / 1000.0)
           WHERE game_id = $1 AND idx = (SELECT current_idx FROM p) AND EXISTS (SELECT 1 FROM g)
         )
         SELECT state_version::text AS v FROM g`,
        base,
      );
      break;
    case "close":
      // End the current question now (everyone sees the results; later answers are refused).
      rows = await db.write<{ v: string }>(
        "host.close_question",
        `WITH g AS (
           UPDATE games SET status = 'reveal', question_deadline_at = least(question_deadline_at, to_timestamp($5 / 1000.0)), ${TOUCH}
           WHERE id = $1 AND host_id = $2 AND state_version = $3 AND ${CONTROL} AND status = 'question' RETURNING state_version, current_idx
         ), q AS (
           UPDATE game_questions SET ended_at = to_timestamp($5 / 1000.0) WHERE game_id = $1 AND idx = (SELECT current_idx FROM g) AND ended_at IS NULL
         )
         SELECT state_version::text AS v FROM g`,
        base,
      );
      break;
    case "finish":
      rows = await finishSql(db, base, view.currentIdx + 1 >= view.questionCount && view.phase === "reveal" ? "completed" : "host");
      break;
  }
  if (!rows[0]) {
    if (retryOfIdx !== null) return denied(s, gameId, step, "stale");
    log.info("game.step_retry", { host: s.hostId, sid: s.sid, game: gameId, step, idx: view.currentIdx, version: view.version });
    return { ok: false, reason: "stale", idx: view.currentIdx };
  }
  // from -> to, who pressed it (host + session), on which instance (every log line carries `instance`)
  log.info("game.step", {
    host: s.hostId,
    sid: s.sid,
    controller: controllerId,
    game: gameId,
    step: target,
    from: view.phase,
    to: STEP_TARGET[target],
    idx: target === "finish" ? undefined : view.currentIdx + (step === "start" || step === "next" ? 1 : 0),
    version: Number(rows[0].v),
  });
  publishGame(gameId, "state");
  return { ok: true, version: Number(rows[0].v) };
}

function finishSql(q: Q, base: unknown[], reason: string): Promise<{ v: string }[]> {
  return q.write<{ v: string }>(
    "host.finish",
    `WITH g AS (
       UPDATE games SET status = 'finished', finished_at = to_timestamp($5 / 1000.0), finish_reason = $6, join_open = false,
              question_deadline_at = NULL, paused_at = NULL, paused_remaining_ms = NULL, paused_from = NULL, ${TOUCH}
       WHERE id = $1 AND host_id = $2 AND state_version = $3 AND ${CONTROL} RETURNING state_version, current_idx
     ), q AS (
       UPDATE game_questions SET ended_at = to_timestamp($5 / 1000.0) WHERE game_id = $1 AND idx = (SELECT current_idx FROM g) AND ended_at IS NULL
     )
     SELECT state_version::text AS v FROM g`,
    [...base, reason],
  );
}

/** Finish one game left without host actions for 10 minutes (idempotent: only the first call does it). */
export async function autoFinish(gameId: number, nowMs: number): Promise<boolean> {
  const rows = await db.write<{ id: number }>(
    "game.auto_finish",
    `WITH g AS (
       UPDATE games SET status = 'finished', finished_at = to_timestamp($2 / 1000.0), finish_reason = 'inactive', join_open = false,
              question_deadline_at = NULL, paused_at = NULL, paused_remaining_ms = NULL, paused_from = NULL, state_version = state_version + 1
       WHERE id = $1 AND status <> 'finished' AND last_host_action_at < to_timestamp(($2::bigint - $3::bigint) / 1000.0)
       RETURNING id, current_idx
     ), q AS (
       UPDATE game_questions SET ended_at = to_timestamp($2 / 1000.0) WHERE game_id = $1 AND idx = (SELECT current_idx FROM g) AND ended_at IS NULL
     )
     SELECT id FROM g`,
    [gameId, nowMs, AUTO_FINISH_MS],
  );
  if (rows[0]) {
    log.info("game.auto_finished", { game: gameId, reason: "inactive" });
    publishGame(gameId, "state");
  }
  return rows.length > 0;
}

/** Sweep for all inactive games (also done lazily on every read of a game's state). */
export async function finishInactiveGames(nowMs: number, limit = 200): Promise<number[]> {
  const peek = await db.read<{ id: number }>(
    "game.inactive_peek",
    "SELECT id FROM games WHERE status <> 'finished' AND last_host_action_at < to_timestamp(($1::bigint - $2::bigint) / 1000.0) LIMIT 1",
    [nowMs, AUTO_FINISH_MS],
  );
  if (peek.length === 0) return [];
  // Several instances sweep at once: SKIP LOCKED splits the work, the status check makes it once.
  const done = await db.tx("game.auto_finish_sweep", async (q) => {
    const rows = await q.write<{ id: number }>(
      "game.auto_finish_batch",
      `WITH due AS (
         SELECT id FROM games WHERE status <> 'finished' AND last_host_action_at < to_timestamp(($1::bigint - $2::bigint) / 1000.0)
         ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED
       ), g AS (
         UPDATE games SET status = 'finished', finished_at = to_timestamp($1 / 1000.0), finish_reason = 'inactive', join_open = false,
                question_deadline_at = NULL, paused_at = NULL, paused_remaining_ms = NULL, paused_from = NULL, state_version = state_version + 1
         WHERE id IN (SELECT id FROM due) AND status <> 'finished'
         RETURNING id, current_idx
       ), e AS (
         UPDATE game_questions gq SET ended_at = to_timestamp($1 / 1000.0) FROM g WHERE gq.game_id = g.id AND gq.idx = g.current_idx AND gq.ended_at IS NULL
       )
       SELECT id FROM g`,
      [nowMs, AUTO_FINISH_MS, limit],
    );
    return rows.map((r) => r.id);
  });
  for (const id of done) {
    log.info("game.auto_finished", { game: id, reason: "inactive", by: "sweep" });
    publishGame(id, "state");
  }
  return done;
}

export async function setJoinOpen(s: HostSession, gameId: number, open: boolean, nowMs: number, controllerId: string): Promise<StepResult> {
  const rows = await db.write<{ v: string }>(
    "host.join_toggle",
    `UPDATE games SET join_open = $5, ${touch(4)}
     WHERE id = $1 AND host_id = $2 AND status <> 'finished' AND ${control(3)} RETURNING state_version::text AS v`,
    [gameId, s.hostId, controllerId, nowMs, open],
  );
  if (!rows[0]) return denied(s, gameId, open ? "open_join" : "close_join", (await readGame(s, gameId)) ? "not_controller" : "not_found");
  log.info("game.step", { host: s.hostId, sid: s.sid, game: gameId, step: open ? "open_join" : "close_join" });
  publishGame(gameId, "state");
  return { ok: true, version: Number(rows[0].v) };
}

/** Remove a participant: they get a message on their phone and that phone cannot rejoin this game. */
export async function kickPlayer(s: HostSession, gameId: number, playerId: number, nowMs: number, controllerId: string): Promise<StepResult> {
  const rows = await db.write<{ v: string }>(
    "host.kick",
    `WITH g0 AS (
       SELECT id FROM games WHERE id = $1 AND host_id = $2 AND status <> 'finished' AND ${control(3)}
     ), p AS (
       UPDATE players p SET kicked_at = to_timestamp($4 / 1000.0)
       WHERE p.id = $5 AND p.game_id = $1 AND p.kicked_at IS NULL AND EXISTS (SELECT 1 FROM g0)
       RETURNING p.device_id
     ), ban AS (
       INSERT INTO game_bans (game_id, device_id) SELECT $1, device_id FROM p ON CONFLICT DO NOTHING
     )
     UPDATE games SET ${touch(4)} WHERE id = $1 AND EXISTS (SELECT 1 FROM p) RETURNING state_version::text AS v`,
    [gameId, s.hostId, controllerId, nowMs, playerId],
  );
  if (!rows[0]) {
    const r = await readGame(s, gameId);
    return denied(s, gameId, "kick", !r ? "not_found" : r.controller_id !== controllerId ? "not_controller" : "not_allowed", { player: playerId });
  }
  log.info("game.step", { host: s.hostId, sid: s.sid, game: gameId, step: "kick", player: playerId });
  publishGame(gameId, "state");
  return { ok: true, version: Number(rows[0].v) };
}

/** Convenience used by tests and the API: take the lease (if free) and run a step. */
export async function startGame(s: HostSession, gameId: number, nowMs: number, controllerId = "default"): Promise<StepResult> {
  await hostGameState(s, gameId, nowMs, controllerId);
  return hostStep(s, gameId, "start", nowMs, controllerId);
}

export async function nextStep(s: HostSession, gameId: number, nowMs: number, controllerId = "default"): Promise<StepResult> {
  await hostGameState(s, gameId, nowMs, controllerId);
  return hostStep(s, gameId, "next", nowMs, controllerId);
}
