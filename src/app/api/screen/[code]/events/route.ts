import { screenGameId } from "@/lib/domain/screen";
import { error } from "@/lib/http";
import { sseResponse } from "@/lib/sse";

export const dynamic = "force-dynamic";

/** Live signals for the big screen (public by code, like the screen itself). */
export async function GET(req: Request, ctx: { params: Promise<{ code: string }> }): Promise<Response> {
  const id = await screenGameId((await ctx.params).code);
  if (!id) return error(404, "Гру з таким кодом не знайдено");
  return sseResponse(req, id, ["state", "activity"], "screen");
}
