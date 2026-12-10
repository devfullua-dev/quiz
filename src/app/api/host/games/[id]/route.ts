import { NextResponse } from "next/server";
import { gameAccess } from "@/lib/domain/access";
import { hostGameState } from "@/lib/domain/host";
import { error, intId, json, requireHostApi } from "@/lib/http";

export const dynamic = "force-dynamic";

/** Host's live view: phase, timer, answered counter, participants. Owner only. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const nowMs = Date.now();
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const id = intId((await ctx.params).id);
  if (!id) return error(404, "Гру не знайдено");
  const view = await hostGameState(s, id, nowMs);
  if (view) return json(view);
  return (await gameAccess(s, id)) === "forbidden" ? error(403, "Це гра іншого ведучого") : error(404, "Гру не знайдено");
}
