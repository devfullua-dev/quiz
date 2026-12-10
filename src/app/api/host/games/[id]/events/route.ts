import { NextResponse } from "next/server";
import { gameAccess } from "@/lib/domain/access";
import { error, intId, requireHostApi } from "@/lib/http";
import { sseResponse } from "@/lib/sse";

export const dynamic = "force-dynamic";

/** Live signals for the host console: state changes and activity (joins, answers). Owner only. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const id = intId((await ctx.params).id);
  if (!id) return error(404, "Гру не знайдено");
  const a = await gameAccess(s, id);
  if (a !== "ok") return a === "forbidden" ? error(403, "Це гра іншого ведучого") : error(404, "Гру не знайдено");
  return sseResponse(req, id, ["state", "activity"], `host:${s.sid}`);
}
