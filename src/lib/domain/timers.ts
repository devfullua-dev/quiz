import { publishGame } from "../bus";
import { db } from "../db";
import { log } from "../log";
import { ANSWER_GRACE_MS } from "./engine";

/**
 * Timers kept in PostgreSQL, not in memory: a question "ends" when its deadline + 5 s grace has
 * passed or every active participant has answered. Correctness never depends on these jobs (the
 * phase is derived from stored facts on every read); they MATERIALISE the end (status 'reveal',
 * ended_at, state_version + 1) and push the live signal, so screens and phones switch at once.
 *
 * Exactly once with several instances: candidates are locked with FOR UPDATE SKIP LOCKED (two
 * workers never take the same game) and the transition is a conditional UPDATE (status still
 * 'question'), so even a racing host step or a retried job cannot apply it twice.
 */
const DUE_WHERE = `
  g.status = 'question' AND (
    g.question_deadline_at <= to_timestamp(($1::bigint - $2::bigint) / 1000.0)
    OR (
      EXISTS (SELECT 1 FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM answers a WHERE a.player_id = p.id AND a.idx = g.current_idx)
      )
    )
  )`;

/** Close every question that is due. Returns the games this call closed (each game at most once overall). */
export async function closeDueQuestions(nowMs: number, limit = 100): Promise<number[]> {
  // Cheap unlocked check first: most ticks find nothing and must not open a transaction.
  const peek = await db.read<{ id: number }>("timer.peek", `SELECT g.id FROM games g WHERE ${DUE_WHERE} LIMIT 1`, [nowMs, ANSWER_GRACE_MS]);
  if (peek.length === 0) return [];
  const closed = await db.tx("timer.close_questions", async (q) => {
    const due = await q.read<{ id: number }>(
      "timer.due_questions",
      `SELECT g.id FROM games g WHERE ${DUE_WHERE} ORDER BY g.question_deadline_at NULLS LAST, g.id LIMIT $3 FOR UPDATE OF g SKIP LOCKED`,
      [nowMs, ANSWER_GRACE_MS, limit],
    );
    if (due.length === 0) return [];
    const rows = await q.write<{ id: number }>(
      "timer.reveal",
      `WITH g AS (
         UPDATE games SET status = 'reveal', state_version = state_version + 1
         WHERE id = ANY($1::int[]) AND status = 'question'
         RETURNING id, current_idx
       ), e AS (
         UPDATE game_questions gq SET ended_at = to_timestamp($2 / 1000.0)
         FROM g WHERE gq.game_id = g.id AND gq.idx = g.current_idx AND gq.ended_at IS NULL
       )
       SELECT id FROM g`,
      [due.map((d) => d.id), nowMs],
    );
    return rows.map((r) => r.id);
  });
  for (const id of closed) {
    log.info("timer.question_closed", { game: id });
    publishGame(id, "state");
  }
  return closed;
}

/**
 * Called right after an answer is COMMITTED: if it was the last one missing, end the question now.
 * Checked after commit, so of several simultaneous last answers at least one sees all the others;
 * the conditional UPDATE makes it happen once.
 */
export async function closeIfAllAnswered(gameId: number, idx: number, nowMs: number): Promise<boolean> {
  const rows = await db.write<{ id: number }>(
    "timer.all_answered",
    `WITH g AS (
       UPDATE games g SET status = 'reveal', state_version = state_version + 1
       WHERE g.id = $1 AND g.status = 'question' AND g.current_idx = $2
         AND EXISTS (SELECT 1 FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NULL)
         AND NOT EXISTS (
           SELECT 1 FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM answers a WHERE a.player_id = p.id AND a.idx = $2)
         )
       RETURNING g.id
     ), e AS (
       UPDATE game_questions SET ended_at = to_timestamp($3 / 1000.0) WHERE game_id = $1 AND idx = $2 AND ended_at IS NULL AND EXISTS (SELECT 1 FROM g)
     )
     SELECT id FROM g`,
    [gameId, idx, nowMs],
  );
  if (rows.length === 0) return false;
  log.info("timer.question_closed", { game: gameId, idx, reason: "all_answered" });
  publishGame(gameId, "state");
  return true;
}
