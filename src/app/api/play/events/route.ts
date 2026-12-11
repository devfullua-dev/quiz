import { hashToken, playerGame } from "@/lib/domain/play";
import { questionPush } from "@/lib/domain/push";
import { bearer, error } from "@/lib/http";
import { sseResponse } from "@/lib/sse";

export const dynamic = "force-dynamic";

/**
 * Live "your game changed" signals for a phone (token in Authorization, never in the URL); a new
 * question comes in the stream itself (domain/push.ts).
 */
export async function GET(req: Request): Promise<Response> {
  const token = bearer(req);
  if (!token) return error(401, "Потрібен токен учасника");
  const p = await playerGame(token);
  if (!p) return error(401, "Учасника не знайдено — увійдіть знову");
  return sseResponse(req, p.gameId, ["state"], `player:${p.playerId}`, questionPush(p.gameId, p.playerId, hashToken(token)));
}
