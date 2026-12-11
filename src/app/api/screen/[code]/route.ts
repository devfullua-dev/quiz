import { NextResponse } from "next/server";
import { screenState } from "@/lib/domain/screen";
import { error, liveJson } from "@/lib/http";

export const dynamic = "force-dynamic";

/** Big-screen state by game code (public: no answer keys or scores while a question runs). */
export async function GET(_req: Request, ctx: { params: Promise<{ code: string }> }): Promise<NextResponse> {
  const nowMs = Date.now();
  const view = await screenState((await ctx.params).code, nowMs);
  return view ? liveJson(view, nowMs) : error(404, "Гру з таким кодом не знайдено");
}
