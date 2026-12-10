import { NextResponse } from "next/server";
import { gameAccess } from "@/lib/domain/access";
import { answersCsv } from "@/lib/domain/report";
import { error, intId, requireHostApi } from "@/lib/http";
import { log } from "@/lib/log";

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

  const it = answersCsv(id)[Symbol.asyncIterator]();
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await it.next();
        if (done) controller.close();
        else controller.enqueue(enc.encode(value));
      } catch (e) {
        log.warn("report.csv_failed", { game: id, error: e instanceof Error ? e.message : String(e) });
        controller.error(e);
      }
    },
    async cancel() {
      await it.return(undefined);
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="game-${id}-answers.csv"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
