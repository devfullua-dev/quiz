import { publishGame } from "../bus";
import { db } from "../db";
import { errMessage, log } from "../log";
import { ANSWER_GRACE_MS, ANSWER_SETTLE_MS } from "./engine";

/** A question is due this long after its deadline (no answer is accepted after grace; settle lets in-flight ones land). */
const DUE_AFTER_MS = ANSWER_GRACE_MS + ANSWER_SETTLE_MS;

/**
 * Timers kept in PostgreSQL, not in memory: a question "ends" when its deadline + 5 s grace + 2 s
 * settle has passed or every active participant has answered. Writing that end (status 'reveal',
 * ended_at, state_version + 1) is what makes results visible, so it is done by whoever notices
 * first: the worker of any instance (every second), the last answer, or any read of the game
 * (`endQuestionIfDue`). A crashed instance therefore never leaves a question hanging.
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
  const peek = await db.read<{ id: number }>("timer.peek", `SELECT g.id FROM games g WHERE ${DUE_WHERE} LIMIT 1`, [nowMs, DUE_AFTER_MS]);
  if (peek.length === 0) return [];
  const closed = await db.tx("timer.close_questions", async (q) => {
    const due = await q.read<{ id: number }>(
      "timer.due_questions",
      `SELECT g.id FROM games g WHERE ${DUE_WHERE} ORDER BY g.question_deadline_at NULLS LAST, g.id LIMIT $3 FOR UPDATE OF g SKIP LOCKED`,
      [nowMs, DUE_AFTER_MS, limit],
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
    log.info("timer.question_closed", { game: id, from: "closing", to: "reveal", by: "timer" });
    publishGame(id, "state");
  }
  return closed;
}

/**
 * After an answer is committed: check "everyone answered?" in the background, at most one check
 * in flight per game on this instance plus one follow-up. 1 500 near-simultaneous answers cause a
 * handful of checks instead of 1 500, and the answer response does not wait for it. If the
 * instance dies before the check, the timer tick (which also tests "everyone answered") ends it.
 */
const checks = new Map<number, { idx: number; again: boolean }>();

export function scheduleAllAnsweredCheck(gameId: number, idx: number): Promise<void> {
  const running = checks.get(gameId);
  if (running) {
    running.again = true;
    running.idx = Math.max(running.idx, idx);
    return Promise.resolve();
  }
  const st = { idx, again: false };
  checks.set(gameId, st);
  const p = (async () => {
    try {
      do {
        st.again = false;
        await closeIfAllAnswered(gameId, st.idx, Date.now());
      } while (st.again);
    } catch (e) {
      log.warn("timer.all_answered_failed", { game: gameId, error: errMessage(e) });
    } finally {
      checks.delete(gameId);
    }
  })();
  inFlight.add(p);
  void p.finally(() => inFlight.delete(p));
  return p;
}

const inFlight = new Set<Promise<void>>();

/** Tests: wait until every background "everyone answered?" check of this instance has finished. */
export async function allAnsweredChecksIdle(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

/**
 * Called right after an answer is COMMITTED: if it was the last one missing, end the question now.
 * Checked after commit, so of several simultaneous last answers at least one sees all the others;
 * the conditional UPDATE makes it happen once.
 */
/**
 * Write the end of the running question of this game if it is due (see DUE_WHERE). Called by reads
 * that saw it due: at most one call in flight per game on this instance, the others share it, so
 * 1 500 phones reading at the deadline cause one conditional UPDATE, not 1 500.
 */
const ending = new Map<number, Promise<boolean>>();

export function endQuestionIfDue(gameId: number, nowMs: number): Promise<boolean> {
  const running = ending.get(gameId);
  if (running) return running;
  const p = (async () => {
    try {
      const rows = await db.write<{ id: number; idx: number }>(
        "timer.end_if_due",
        `WITH g AS (
           UPDATE games g SET status = 'reveal', state_version = state_version + 1
           WHERE g.id = $3 AND ${DUE_WHERE}
           RETURNING g.id, g.current_idx AS idx
         ), e AS (
           UPDATE game_questions gq SET ended_at = to_timestamp($1 / 1000.0)
           FROM g WHERE gq.game_id = g.id AND gq.idx = g.idx AND gq.ended_at IS NULL
         )
         SELECT id, idx FROM g`,
        [nowMs, DUE_AFTER_MS, gameId],
      );
      const r = rows[0];
      if (!r) return false;
      log.info("timer.question_closed", { game: gameId, idx: r.idx, from: "closing", to: "reveal", by: "read" });
      publishGame(gameId, "state");
      return true;
    } catch (e) {
      log.warn("timer.end_if_due_failed", { game: gameId, error: errMessage(e) });
      return false;
    } finally {
      ending.delete(gameId);
    }
  })();
  ending.set(gameId, p);
  return p;
}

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
  log.info("timer.question_closed", { game: gameId, idx, from: "question", to: "reveal", by: "all_answered" });
  publishGame(gameId, "state");
  return true;
}
