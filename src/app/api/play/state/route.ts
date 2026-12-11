import { NextResponse } from "next/server";
import { playerState } from "@/lib/domain/play";
import { bearer, error, liveJson } from "@/lib/http";

export const dynamic = "force-dynamic";

/** Participant's view of the game. Never contains answer keys while a question is running. */
export async function GET(req: Request): Promise<NextResponse> {
  const nowMs = Date.now(); // taken before any storage latency
  const token = bearer(req);
  if (!token) return error(401, "Потрібен токен учасника");
  const view = await playerState(token, nowMs);
  return view ? liveJson(view, nowMs) : error(401, "Учасника не знайдено — увійдіть знову");
}
