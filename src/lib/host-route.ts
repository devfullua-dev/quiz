import { NextResponse } from "next/server";
import type { StepResult } from "./domain/host";
import { error, intId, json, requireHostApi } from "./http";
import type { HostSession } from "./session";

/** Console instance id (one per open console tab): `X-Controller-Id`. */
export function controllerIdOf(req: Request): string | null {
  const v = req.headers.get("x-controller-id");
  return v && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null;
}

/** Shared wrapper for host step endpoints: session, controller id, id parsing, uniform responses. */
export async function hostStep(
  req: Request,
  params: Promise<Record<string, string>>,
  run: (s: HostSession, gameId: number, p: Record<string, string>, nowMs: number, controllerId: string) => Promise<StepResult>,
): Promise<NextResponse> {
  const nowMs = Date.now();
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const p = await params;
  const id = intId(p.id);
  if (!id) return error(404, "Гру не знайдено");
  const controllerId = controllerIdOf(req);
  if (!controllerId) return error(400, "Потрібен X-Controller-Id");
  const r = await run(s, id, p, nowMs, controllerId);
  if (r.ok) return json({ ok: true, version: r.version });
  if (r.reason === "not_found") return error(404, "Гру не знайдено");
  if (r.reason === "not_controller") return error(409, "Пультом зараз керує інший пристрій", { reason: r.reason });
  if (r.reason === "stale") return error(409, "Стан гри змінився — оновіть", { reason: r.reason });
  return error(409, "Цей крок зараз недоступний", { reason: r.reason });
}
