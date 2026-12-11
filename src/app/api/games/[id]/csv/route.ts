import { NextResponse } from "next/server";
import { csvResponse } from "@/lib/csv-response";
import { gameAccess } from "@/lib/domain/access";
import { answersCsv } from "@/lib/domain/report";
import { error, intId, requireHostApi } from "@/lib/http";

export const dynamic = "force-dynamic";

/**
 * All answers of a game as CSV, streamed: rows are read from a cursor batch by batch and written
 * as they come (no full result in memory). If the client goes away, the cursor is closed.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const id = intId((await ctx.params).id);
  if (!id) return error(404, "Гру не знайдено");
  const access = await gameAccess(s, id);
  if (access !== "ok") return access === "forbidden" ? error(403, "Це гра іншого ведучого") : error(404, "Гру не знайдено");
  return csvResponse(answersCsv(id), `game-${id}-answers.csv`, { game: id });
}
