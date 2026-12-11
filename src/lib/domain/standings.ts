import { db } from "../db";

/**
 * Place and gap to the next participant, as shown on every phone after a question.
 *
 * Computing them per phone read means a count over the whole game for each of 1 500 reads after
 * every signal. Instead each instance reads the game's table once per state version and answers
 * every phone from memory (binary search). The table is the score of every active participant as
 * of the end of question `idx` (answers with idx <= current), so it is exact even if the host has
 * already opened the next question by the time it is read. Results are shown only after the end of
 * the question is written (no answer can be added later), so the table cannot change under it.
 */
interface Board {
  at: number;
  scores: Promise<number[]>; // descending
}

const boards = new Map<string, Board>();
const KEEP_MS = 120_000;

function board(gameId: number, idx: number, version: number): Promise<number[]> {
  const key = `${gameId}:${version}`;
  const now = Date.now();
  const hit = boards.get(key);
  if (hit) return hit.scores;
  const scores = db
    .read<{ score: number }>(
      "standings.board",
      `SELECT coalesce(sum(a.points), 0)::int AS score
       FROM players p LEFT JOIN answers a ON a.player_id = p.id AND a.idx <= $2
       WHERE p.game_id = $1 AND p.kicked_at IS NULL
       GROUP BY p.id
       ORDER BY 1 DESC`,
      [gameId, idx],
    )
    .then((rows) => rows.map((r) => r.score));
  boards.set(key, { at: now, scores });
  scores.catch(() => boards.delete(key));
  if (boards.size > 200) for (const [k, b] of boards) if (now - b.at > KEEP_MS) boards.delete(k);
  return scores;
}

/** Rank among active participants (ties share a place: 1, 2, 2, 4) and points behind the next higher score. */
export function placeIn(scores: readonly number[], mine: number): { rank: number; gap: number | null; players: number } {
  let lo = 0;
  let hi = scores.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((scores[mid] as number) > mine) lo = mid + 1;
    else hi = mid;
  }
  return { rank: lo + 1, gap: lo > 0 ? (scores[lo - 1] as number) - mine : null, players: scores.length };
}

export async function standing(gameId: number, idx: number, version: number, mine: number): Promise<{ rank: number; gap: number | null; players: number }> {
  return placeIn(await board(gameId, idx, version), mine);
}

/** Test helper. */
export function resetStandings(): void {
  boards.clear();
}
