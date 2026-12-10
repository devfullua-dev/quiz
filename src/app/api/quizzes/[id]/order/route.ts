import { NextResponse } from "next/server";
import { reorderQuestions } from "@/lib/domain/quizzes";
import { error, intId, json, readJson, requireHostApi } from "@/lib/http";

/** Reorder questions: { ids: number[] } — must list every question of the quiz exactly once. */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const id = intId((await ctx.params).id);
  const body = (await readJson(req)) as { ids?: unknown } | undefined;
  const ids = Array.isArray(body?.ids) ? body.ids.map(intId) : [];
  if (!id || ids.length === 0 || ids.some((x) => x === null)) return error(400, "Потрібен список id питань");
  const ok = await reorderQuestions(s, id, ids as number[]);
  return ok ? json({ ok: true }) : error(409, "Список питань змінився — оновіть сторінку");
}
