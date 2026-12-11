import { db } from "../db";
import { errMessage, log } from "../log";

/**
 * "Question shown to this participant at" (server clock) — the start of THEIR answering time.
 *
 * Recorded at the moment of delivery (an SSE push or a state read) and written in batches: one
 * INSERT per (game, question) per instance every VIEW_BATCH_MS instead of 1 500 writes when a
 * question starts. The phone never waits for the write; an answer from the same phone waits for
 * its own pending write on this instance. Should a write fail or the instance die first, the
 * answer is timed from the question's start instead (never in the participant's favour).
 */
export const VIEW_BATCH_MS = 50;

interface Batch {
  gameId: number;
  idx: number;
  rows: Map<number, number>; // player -> shown at (ms)
  keys: string[];
  done: Promise<void>;
  release: () => void;
}

const batches = new Map<string, Batch>();
/** tokenHash:idx -> the write that carries this phone's "shown at". */
const pending = new Map<string, Promise<void>>();

const viewKey = (tokenHash: string, idx: number) => `${tokenHash}:${idx}`;

/** Already recorded on this instance and not written yet (so the DB does not know it). */
export const viewPending = (tokenHash: string, idx: number): boolean => pending.has(viewKey(tokenHash, idx));

/** Wait for this phone's pending "shown at" write of question idx, if this instance has one. */
export async function viewWritten(tokenHash: string, idx: number): Promise<void> {
  await pending.get(viewKey(tokenHash, idx));
}

export function recordView(gameId: number, playerId: number, tokenHash: string, idx: number, shownMs: number): void {
  const key = viewKey(tokenHash, idx);
  if (pending.has(key)) return;
  const bk = `${gameId}:${idx}`;
  let b = batches.get(bk);
  if (!b) {
    let release = () => {};
    const done = new Promise<void>((r) => (release = r));
    const nb: Batch = { gameId, idx, rows: new Map(), keys: [], done, release };
    b = nb;
    batches.set(bk, nb);
    setTimeout(() => void flush(bk, nb), VIEW_BATCH_MS);
  }
  if (!b.rows.has(playerId)) b.rows.set(playerId, shownMs);
  b.keys.push(key);
  pending.set(key, b.done);
}

async function flush(bk: string, b: Batch): Promise<void> {
  batches.delete(bk);
  try {
    await db.write(
      "play.view_batch",
      `INSERT INTO question_views (game_id, player_id, idx, shown_at)
       SELECT $1, t.pid, $2, to_timestamp(t.ms / 1000.0) FROM unnest($3::int[], $4::float8[]) AS t(pid, ms)
       ON CONFLICT DO NOTHING`,
      [b.gameId, b.idx, [...b.rows.keys()], [...b.rows.values()]],
    );
  } catch (e) {
    log.warn("play.view_failed", { game: b.gameId, idx: b.idx, players: b.rows.size, error: errMessage(e) });
  } finally {
    for (const k of b.keys) pending.delete(k);
    b.release();
  }
}

/** Tests: wait until every recorded view of this instance is written. */
export async function viewsIdle(): Promise<void> {
  while (pending.size > 0) await Promise.all([...new Set(pending.values())]);
}
