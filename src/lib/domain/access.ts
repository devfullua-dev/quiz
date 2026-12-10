import { db } from "../db";
import { log } from "../log";
import type { HostSession } from "../session";

/**
 * Ownership checks: a host sees and changes only their own quizzes, games and reports.
 * Each check is one indexed read; a denial is logged with the session id for audit.
 * Public library quizzes are readable by everyone but editable by no one (copy first).
 */
export type Access = "ok" | "not_found" | "forbidden";

export async function quizAccess(s: HostSession | null, quizId: number, mode: "read" | "write"): Promise<Access> {
  const rows = await db.read<{ owner_id: number | null; is_public: boolean }>("access.quiz", "SELECT owner_id, is_public FROM quizzes WHERE id = $1", [quizId]);
  const q = rows[0];
  if (!q) return "not_found";
  if (mode === "read" && q.is_public) return "ok";
  if (s && q.owner_id === s.hostId) return "ok";
  log.warn("access.denied", { resource: "quiz", id: quizId, mode, host: s?.hostId ?? null, sid: s?.sid ?? null });
  return "forbidden";
}

export async function gameAccess(s: HostSession | null, gameId: number): Promise<Access> {
  const rows = await db.read<{ host_id: number }>("access.game", "SELECT host_id FROM games WHERE id = $1", [gameId]);
  const g = rows[0];
  if (!g) return "not_found";
  if (s && g.host_id === s.hostId) return "ok";
  log.warn("access.denied", { resource: "game", id: gameId, host: s?.hostId ?? null, sid: s?.sid ?? null });
  return "forbidden";
}
