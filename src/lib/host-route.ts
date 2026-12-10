import { NextResponse } from "next/server";
import type { StepResult } from "./domain/host";
import { error, intId, json, requireHostApi } from "./http";
import type { HostSession } from "./session";

/** Shared wrapper for host step endpoints: session, id parsing, uniform step responses. */
export async function hostStep(
  req: Request,
  params: Promise<Record<string, string>>,
  run: (s: HostSession, gameId: number, p: Record<string, string>, nowMs: number) => Promise<StepResult>,
): Promise<NextResponse> {
  const nowMs = Date.now();
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const p = await params;
  const id = intId(p.id);
  if (!id) return error(404, "Гру не знайдено");
  const r = await run(s, id, p, nowMs);
  if (r.ok) return json({ ok: true, version: r.version });
  if (r.reason === "not_found") return error(404, "Гру не знайдено");
  if (r.reason === "stale") return error(409, "Стан гри змінився — оновіть", { reason: r.reason });
  return error(409, "Цей крок зараз недоступний", { reason: r.reason });
}
