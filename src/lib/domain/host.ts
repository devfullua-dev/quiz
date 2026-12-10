import { db } from "../db";
import { log } from "../log";
import type { HostSession } from "../session";
import { effectivePhase, revealAnswer, type EffectivePhase, type GameStatus, type RevealedAnswer } from "./engine";
import type { CorrectKey, QuestionKind } from "./questions";

/**
 * Host side of a game (lobby and the basic steps). Every step is checked on the server against
 * the current phase and applied with compare-and-set on `state_version`, so a double click or a
 * second device cannot apply a step twice. Task 4 adds pause / skip / early end / controller lease.
 */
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
  status: GameStatus;
  phase: EffectivePhase;
  joinOpen: boolean;
  version: number;
  currentIdx: number;
  questionCount: number;
  remainingMs: number | null;
  answered: number;
  activePlayers: number;
  question: { idx: number; kind: QuestionKind; text: string; options: string[]; timeLimitSec: number; imageUrl: string | null } | null;
  /** Only after the question has ended. */
  correctAnswer: RevealedAnswer | null;
  players: HostPlayer[];
}

interface Row {
  id: number;
  code: string;
  title: string;
  status: GameStatus;
  join_open: boolean;
  state_version: string;
  current_idx: number;
  question_count: number;
  deadline_ms: string | null;
  kind: QuestionKind | null;
  text: string | null;
  options: string[] | null;
  correct: CorrectKey | null;
  time_limit_sec: number | null;
  image_url: string | null;
  players: HostPlayer[] | null;
}

export async function hostGameState(s: HostSession, gameId: number, nowMs: number): Promise<HostGameView | null> {
  const rows = await db.read<Row>(
    "host.state",
    `SELECT g.id, g.code, g.title, g.status, g.join_open, g.state_version::text, g.current_idx, g.question_count,
            (extract(epoch FROM g.question_deadline_at) * 1000)::bigint::text AS deadline_ms,
            gq.kind, gq.text, gq.options, gq.correct, gq.time_limit_sec, gq.image_url,
            (SELECT json_agg(json_build_object('id', p.id, 'name', p.name, 'score', p.score, 'kicked', p.kicked_at IS NOT NULL,
                     'answered', EXISTS (SELECT 1 FROM answers a WHERE a.player_id = p.id AND a.idx = g.current_idx))
                     ORDER BY p.score DESC, p.joined_at)
               FROM players p WHERE p.game_id = g.id) AS players
     FROM games g LEFT JOIN game_questions gq ON gq.game_id = g.id AND gq.idx = g.current_idx
     WHERE g.id = $1 AND g.host_id = $2`,
    [gameId, s.hostId],
  );
  const r = rows[0];
  if (!r) return null;
  const players = r.players ?? [];
  const active = players.filter((p) => !p.kicked);
  const answered = active.filter((p) => p.answered).length;
  const deadlineMs = r.deadline_ms === null ? null : Number(r.deadline_ms);
  const phase = effectivePhase({ status: r.status, deadlineMs, answered, activePlayers: active.length }, nowMs);
  return {
    id: r.id,
    code: r.code,
    title: r.title,
    status: r.status,
    phase,
    joinOpen: r.join_open,
    version: Number(r.state_version),
    currentIdx: r.current_idx,
    questionCount: r.question_count,
    remainingMs: phase === "question" && deadlineMs !== null ? Math.max(0, deadlineMs - nowMs) : null,
    answered,
    activePlayers: active.length,
    question: r.kind !== null ? { idx: r.current_idx, kind: r.kind, text: r.text ?? "", options: r.options ?? [], timeLimitSec: r.time_limit_sec ?? 0, imageUrl: r.image_url } : null,
    correctAnswer: (phase === "reveal" || phase === "finished") && r.correct !== null ? revealAnswer(r.correct) : null,
    players,
  };
}

export type StepResult = { ok: true; version: number } | { ok: false; reason: "not_found" | "not_allowed" | "stale" };

function denied(s: HostSession, gameId: number, step: string, reason: string, extra: Record<string, unknown> = {}): StepResult {
  log.warn("game.step_rejected", { host: s.hostId, sid: s.sid, game: gameId, step, reason, ...extra });
  return { ok: false, reason: reason === "not_found" ? "not_found" : reason === "stale" ? "stale" : "not_allowed" };
}

export async function setJoinOpen(s: HostSession, gameId: number, open: boolean): Promise<StepResult> {
  const rows = await db.write<{ v: string }>(
    "host.join_toggle",
    `UPDATE games SET join_open = $3, state_version = state_version + 1, last_host_action_at = now()
     WHERE id = $1 AND host_id = $2 AND status <> 'finished' RETURNING state_version::text AS v`,
    [gameId, s.hostId, open],
  );
  if (!rows[0]) return denied(s, gameId, open ? "open_join" : "close_join", "not_found");
  log.info("game.step", { host: s.hostId, game: gameId, step: open ? "open_join" : "close_join" });
  return { ok: true, version: Number(rows[0].v) };
}

/** Remove a participant: they get a message on their phone and that phone cannot rejoin this game. */
export async function kickPlayer(s: HostSession, gameId: number, playerId: number): Promise<StepResult> {
  const rows = await db.write<{ v: string }>(
    "host.kick",
    `WITH p AS (
       UPDATE players p SET kicked_at = now() FROM games g
       WHERE p.id = $3 AND p.game_id = $1 AND g.id = p.game_id AND g.host_id = $2 AND p.kicked_at IS NULL
       RETURNING p.device_id
     ), ban AS (
       INSERT INTO game_bans (game_id, device_id) SELECT $1, device_id FROM p ON CONFLICT DO NOTHING
     )
     UPDATE games SET state_version = state_version + 1 WHERE id = $1 AND EXISTS (SELECT 1 FROM p) RETURNING state_version::text AS v`,
    [gameId, s.hostId, playerId],
  );
  if (!rows[0]) return denied(s, gameId, "kick", "not_found", { player: playerId });
  log.info("game.step", { host: s.hostId, game: gameId, step: "kick", player: playerId });
  return { ok: true, version: Number(rows[0].v) };
}

/** lobby -> first question. */
export async function startGame(s: HostSession, gameId: number, nowMs: number): Promise<StepResult> {
  return openQuestion(s, gameId, nowMs, "start");
}

/** After the question has ended: next question, or finish after the last one. */
export async function nextStep(s: HostSession, gameId: number, nowMs: number): Promise<StepResult> {
  return openQuestion(s, gameId, nowMs, "next");
}

async function openQuestion(s: HostSession, gameId: number, nowMs: number, step: "start" | "next"): Promise<StepResult> {
  const view = await hostGameState(s, gameId, nowMs);
  if (!view) return denied(s, gameId, step, "not_found");
  if (step === "start" && view.phase !== "lobby") return denied(s, gameId, step, "not_allowed", { phase: view.phase });
  if (step === "next" && view.phase !== "reveal") return denied(s, gameId, step, "not_allowed", { phase: view.phase });
  const nextIdx = view.currentIdx + 1;
  if (nextIdx >= view.questionCount) {
    const rows = await db.write<{ v: string }>(
      "host.finish",
      `WITH g AS (
         UPDATE games SET status = 'finished', finished_at = to_timestamp($4 / 1000.0), finish_reason = 'completed',
                state_version = state_version + 1, last_host_action_at = now(), join_open = false
         WHERE id = $1 AND host_id = $2 AND state_version = $3 RETURNING state_version, current_idx
       ), q AS (
         UPDATE game_questions SET ended_at = to_timestamp($4 / 1000.0) WHERE game_id = $1 AND idx = (SELECT current_idx FROM g) AND ended_at IS NULL
       )
       SELECT state_version::text AS v FROM g`,
      [gameId, s.hostId, view.version, nowMs],
    );
    if (!rows[0]) return denied(s, gameId, "finish", "stale");
    log.info("game.step", { host: s.hostId, game: gameId, step: "finish" });
    return { ok: true, version: Number(rows[0].v) };
  }
  const rows = await db.write<{ v: string }>(
    "host.open_question",
    `WITH lim AS (SELECT time_limit_sec FROM game_questions WHERE game_id = $1 AND idx = $4),
     g AS (
       UPDATE games SET status = 'question', current_idx = $4,
              question_started_at = to_timestamp($5 / 1000.0),
              question_deadline_at = to_timestamp(($5 + (SELECT time_limit_sec FROM lim) * 1000) / 1000.0),
              started_at = coalesce(started_at, to_timestamp($5 / 1000.0)),
              state_version = state_version + 1, last_host_action_at = now()
       WHERE id = $1 AND host_id = $2 AND state_version = $3 RETURNING state_version
     ), prev AS (
       UPDATE game_questions SET ended_at = to_timestamp($5 / 1000.0) WHERE game_id = $1 AND idx = $4 - 1 AND ended_at IS NULL AND EXISTS (SELECT 1 FROM g)
     ), cur AS (
       UPDATE game_questions SET started_at = to_timestamp($5 / 1000.0),
              deadline_at = to_timestamp(($5 + time_limit_sec * 1000) / 1000.0)
       WHERE game_id = $1 AND idx = $4 AND EXISTS (SELECT 1 FROM g)
     )
     SELECT state_version::text AS v FROM g`,
    [gameId, s.hostId, view.version, nextIdx, nowMs],
  );
  if (!rows[0]) return denied(s, gameId, step, "stale");
  log.info("game.step", { host: s.hostId, game: gameId, step, idx: nextIdx });
  return { ok: true, version: Number(rows[0].v) };
}
