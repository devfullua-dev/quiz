import type { PublicQuestion } from "../../sim/contract";
import { db } from "../db";
import { effectivePhase, questionDue, revealAnswer, type EffectivePhase, type GameStatus, type RevealedAnswer } from "./engine";
import { AUTO_FINISH_MS, autoFinish } from "./host";
import type { CorrectKey, QuestionKind } from "./questions";
import { endQuestionIfDue } from "./timers";

/**
 * Big screen (/screen/[code]): public by game code, so it shows only what the whole room may see.
 * While a question runs there is NO answer key and NO leaderboard (scores change at answer time and
 * would reveal who was right); both appear once the question has ended.
 */
export interface LeaderRow {
  rank: number;
  name: string;
  score: number;
}

export interface ScreenView {
  code: string;
  title: string;
  phase: EffectivePhase;
  version: number;
  questionCount: number;
  currentIdx: number;
  question: PublicQuestion | null;
  remainingMs: number | null;
  pausedRemainingMs: number | null;
  answered: number;
  activePlayers: number;
  /** Lobby: who is in (latest first, capped), and how many in total. */
  lobby: { names: string[]; total: number } | null;
  /** After the question: the answer, how many chose each option (choice questions), how many were right. */
  reveal: { correctAnswer: RevealedAnswer; distribution: number[] | null; correct: number; answered: number } | null;
  leaderboard: LeaderRow[] | null;
}

export const LOBBY_NAMES = 60;
export const LEADERBOARD_SIZE = 10;

interface Row {
  id: number;
  code: string;
  title: string;
  status: GameStatus;
  state_version: string;
  question_count: number;
  current_idx: number;
  deadline_ms: string | null;
  paused_remaining_ms: number | null;
  last_action_ms: string;
  kind: QuestionKind | null;
  text: string | null;
  options: string[] | null;
  correct: CorrectKey | null;
  time_limit_sec: number | null;
  image_url: string | null;
  active_players: number;
  answered: number;
}

const GAME_SQL = `
SELECT g.id, g.code, g.title, g.status, g.state_version::text, g.question_count, g.current_idx,
       (extract(epoch FROM g.question_deadline_at) * 1000)::bigint::text AS deadline_ms, g.paused_remaining_ms,
       (extract(epoch FROM g.last_host_action_at) * 1000)::bigint::text AS last_action_ms,
       gq.kind, gq.text, gq.options, gq.correct, gq.time_limit_sec, gq.image_url,
       (SELECT count(*)::int FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NULL) AS active_players,
       (SELECT count(*)::int FROM answers a JOIN players p ON p.id = a.player_id
         WHERE a.game_id = g.id AND a.idx = g.current_idx AND p.kicked_at IS NULL) AS answered
FROM games g LEFT JOIN game_questions gq ON gq.game_id = g.id AND gq.idx = g.current_idx
WHERE g.code = $1
ORDER BY (g.status <> 'finished') DESC, g.created_at DESC
LIMIT 1`;

/** The running game with this code (or the latest finished one). null = no such game. */
export async function screenState(code: string, nowMs: number): Promise<ScreenView | null> {
  if (!/^\d{6}$/.test(code)) return null;
  let rows = await db.read<Row>("screen.game", GAME_SQL, [code]);
  const first = rows[0];
  if (!first) return null;
  if (first.status !== "finished" && nowMs - Number(first.last_action_ms) > AUTO_FINISH_MS && (await autoFinish(first.id, nowMs))) {
    rows = await db.read<Row>("screen.game", GAME_SQL, [code]);
  }
  let r = rows[0] ?? first;
  const facts = (x: Row) => ({ status: x.status, deadlineMs: x.deadline_ms === null ? null : Number(x.deadline_ms), answered: x.answered, activePlayers: x.active_players });
  if (questionDue(facts(r), nowMs)) {
    await endQuestionIfDue(r.id, nowMs); // whoever wrote it, our row is stale now
    r = (await db.read<Row>("screen.game", GAME_SQL, [code]))[0] ?? r;
  }
  const deadlineMs = r.deadline_ms === null ? null : Number(r.deadline_ms);
  const phase = effectivePhase({ status: r.status, deadlineMs, answered: r.answered, activePlayers: r.active_players }, nowMs);
  const ended = phase === "reveal" || phase === "finished";
  const question: PublicQuestion | null =
    r.kind !== null && phase !== "lobby"
      ? { idx: r.current_idx, kind: r.kind, text: r.text ?? "", options: r.options ?? [], timeLimitSec: r.time_limit_sec ?? 0, imageUrl: r.image_url }
      : null;

  let lobby: ScreenView["lobby"] = null;
  if (phase === "lobby") {
    const names = await db.read<{ name: string }>(
      "screen.lobby",
      "SELECT name FROM players WHERE game_id = $1 AND kicked_at IS NULL ORDER BY joined_at DESC, id DESC LIMIT $2",
      [r.id, LOBBY_NAMES],
    );
    lobby = { names: names.map((n) => n.name), total: r.active_players };
  }

  let reveal: ScreenView["reveal"] = null;
  let leaderboard: LeaderRow[] | null = null;
  if (ended) {
    if (r.correct !== null && r.current_idx >= 0) {
      const stats = await db.read<{ i: number | null; n: number; correct: number; answered: number }>(
        "screen.distribution",
        `WITH a AS (
           SELECT a.payload, a.is_correct FROM answers a JOIN players p ON p.id = a.player_id
           WHERE a.game_id = $1 AND a.idx = $2 AND p.kicked_at IS NULL
         )
         SELECT NULL::int AS i, 0 AS n, count(*) FILTER (WHERE is_correct)::int AS correct, count(*)::int AS answered FROM a
         UNION ALL
         SELECT x.i::int, count(*)::int, 0, 0 FROM a, jsonb_array_elements_text(CASE WHEN $3 IN ('single', 'multi') THEN a.payload -> 'indexes' ELSE '[]'::jsonb END) AS x(i)
         GROUP BY x.i`,
        [r.id, r.current_idx, r.kind],
      );
      const total = stats.find((x) => x.i === null);
      let distribution: number[] | null = null;
      if (r.kind === "single" || r.kind === "multi") {
        distribution = (r.options ?? []).map((_, i) => stats.find((x) => x.i === i)?.n ?? 0);
      }
      reveal = { correctAnswer: revealAnswer(r.correct), distribution, correct: total?.correct ?? 0, answered: total?.answered ?? 0 };
    }
    leaderboard = await topPlayers(r.id, LEADERBOARD_SIZE);
  }

  return {
    code: r.code,
    title: r.title,
    phase,
    version: Number(r.state_version),
    questionCount: r.question_count,
    currentIdx: r.current_idx,
    question: phase === "lobby" ? null : question,
    remainingMs: phase === "question" && deadlineMs !== null ? Math.max(0, deadlineMs - nowMs) : null,
    pausedRemainingMs: phase === "paused" ? r.paused_remaining_ms : null,
    answered: r.answered,
    activePlayers: r.active_players,
    lobby,
    reveal,
    leaderboard,
  };
}

/** Game id behind a screen code (the running game, else the latest finished one). */
export async function screenGameId(code: string): Promise<number | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const rows = await db.read<{ id: number }>(
    "screen.game_id",
    "SELECT id FROM games WHERE code = $1 ORDER BY (status <> 'finished') DESC, created_at DESC LIMIT 1",
    [code],
  );
  return rows[0]?.id ?? null;
}

/** Standard competition ranking (1, 2, 2, 4): equal scores share a place. */
export async function topPlayers(gameId: number, limit: number): Promise<LeaderRow[]> {
  return db.read<LeaderRow>(
    "game.leaderboard",
    `SELECT rank() OVER (ORDER BY score DESC)::int AS rank, name, score
     FROM players WHERE game_id = $1 AND kicked_at IS NULL
     ORDER BY score DESC, joined_at, id LIMIT $2`,
    [gameId, limit],
  );
}
