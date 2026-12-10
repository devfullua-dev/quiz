import { NextResponse } from "next/server";
import { joinGame } from "@/lib/domain/play";
import { json, readJson } from "@/lib/http";
import { clientIp } from "@/lib/ratelimit";

const STATUS = { not_found: 404, closed: 403, banned: 403, name_taken: 409, rate_limited: 429, invalid: 400 } as const;

/** Participant joins by game code and name only (no registration). */
export async function POST(req: Request): Promise<NextResponse> {
  const nowMs = Date.now();
  const r = await joinGame(await readJson(req), { nowMs, ip: clientIp(req) });
  if (r.ok) return json({ playerId: r.playerId, token: r.token, name: r.name });
  return json({ error: r.error, message: r.message }, STATUS[r.error]);
}
