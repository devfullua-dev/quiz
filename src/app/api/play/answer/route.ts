import { NextResponse } from "next/server";
import { submitAnswer } from "@/lib/domain/play";
import { bearer, error, json, readJson } from "@/lib/http";

/**
 * One answer per question. The arrival time is taken FIRST, before reading the body or touching
 * storage, so neither the artificial latency nor a slow upload counts against the participant.
 * The response comes only after the answer is committed.
 */
export async function POST(req: Request): Promise<NextResponse> {
  const nowMs = Date.now();
  const token = bearer(req);
  if (!token) return error(401, "Потрібен токен учасника");
  const r = await submitAnswer(token, await readJson(req), { nowMs });
  return r ? json(r) : error(401, "Учасника не знайдено — увійдіть знову");
}
