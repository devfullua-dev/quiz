import type { PushedQuestion } from "../../sim/contract";
import type { GameEvent } from "../bus";
import { db } from "../db";
import type { QuestionKind } from "./questions";
import { recordView, viewPending } from "./views";

/**
 * Question delivery over the live stream.
 *
 * When a question starts, every phone used to re-read its state: 3 000 HTTP requests in the same
 * second queued in Node and in the DB pool, and the question reached phones 1.5–5 s after the
 * host's press. Now each instance reads the game ONCE per signal (shared by all its streams) and
 * pushes the public question to every phone that has not seen it yet; the push itself is the
 * delivery, so "shown at" is the server clock at the moment it is written to that phone's stream.
 *
 * Only what the whole room may see goes out (text, options, time left) — the same fields as the
 * phone's own state read. Everything else (pause/resume, results, kicks, a phone that already saw
 * the question) still goes as a plain "change" signal and the phone re-reads its own state.
 */
export type Deliver = (event: string, data: unknown) => boolean;
/** Handle a signal for one stream; false = not handled here, send the plain "change" signal. */
export type Push = (e: GameEvent, deliver: Deliver) => Promise<boolean>;

interface Snapshot {
  status: string;
  current_idx: number;
  question_count: number;
  join_open: boolean;
  state_version: string;
  deadline_ms: string | null;
  kind: QuestionKind | null;
  text: string | null;
  options: string[] | null;
  time_limit_sec: number | null;
  image_url: string | null;
  kicked: number[];
  viewed: number[];
}

const SNAPSHOT_SQL = `
SELECT g.status, g.current_idx, g.question_count, g.join_open, g.state_version::text,
       (extract(epoch FROM g.question_deadline_at) * 1000)::bigint::text AS deadline_ms,
       gq.kind, gq.text, gq.options, gq.time_limit_sec, gq.image_url,
       ARRAY(SELECT p.id FROM players p WHERE p.game_id = g.id AND p.kicked_at IS NOT NULL) AS kicked,
       ARRAY(SELECT v.player_id FROM players p JOIN question_views v ON v.player_id = p.id AND v.idx = g.current_idx
             WHERE p.game_id = g.id) AS viewed
FROM games g
LEFT JOIN game_questions gq ON gq.game_id = g.id AND gq.idx = g.current_idx
WHERE g.id = $1`;

interface Prepared {
  s: Snapshot;
  kicked: Set<number>;
  viewed: Set<number>;
}

/**
 * One read per signal per instance: the bus hands the SAME event object to every stream of the
 * game, so it keys the shared read (a later signal is a new object and gets a fresh read).
 */
const reads = new WeakMap<GameEvent, Promise<Prepared | null>>();

function snapshotFor(e: GameEvent): Promise<Prepared | null> {
  let p = reads.get(e);
  if (!p) {
    p = db.read<Snapshot>("push.snapshot", SNAPSHOT_SQL, [e.game]).then((rows) => {
      const s = rows[0];
      return s ? { s, kicked: new Set(s.kicked), viewed: new Set(s.viewed) } : null;
    });
    reads.set(e, p);
  }
  return p;
}

export function questionPush(gameId: number, playerId: number, tokenHash: string): Push {
  return async (e, deliver) => {
    if (e.kind !== "state" || e.game !== gameId) return false;
    const snap = await snapshotFor(e);
    if (!snap) return false;
    const { s } = snap;
    const nowMs = Date.now();
    const deadlineMs = s.deadline_ms === null ? null : Number(s.deadline_ms);
    if (s.status !== "question" || s.kind === null || deadlineMs === null || deadlineMs <= nowMs) return false;
    // Seen already (it may have answered): it re-reads its own state instead.
    if (snap.kicked.has(playerId) || snap.viewed.has(playerId) || viewPending(tokenHash, s.current_idx)) return false;
    const data: PushedQuestion = {
      version: Number(s.state_version),
      questionCount: s.question_count,
      joinOpen: s.join_open,
      question: { idx: s.current_idx, kind: s.kind, text: s.text ?? "", options: s.options ?? [], timeLimitSec: s.time_limit_sec ?? 0, imageUrl: s.image_url },
      remainingMs: Math.max(0, deadlineMs - nowMs),
    };
    if (!deliver("question", data)) return true; // stream closed: nothing shown, nothing recorded
    recordView(gameId, playerId, tokenHash, s.current_idx, nowMs);
    return true;
  };
}
