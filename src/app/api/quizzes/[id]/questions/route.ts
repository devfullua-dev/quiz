import { NextResponse } from "next/server";
import { addQuestion, parseQuestionData, ValidationError } from "@/lib/domain/quizzes";
import { error, intId, json, readJson, requireHostApi } from "@/lib/http";

/** Add a question at the end. Optional body { data } (used to restore a question deleted in another tab). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const id = intId((await ctx.params).id);
  if (!id) return error(404, "Вікторину не знайдено");
  const body = (await readJson(req)) as { data?: unknown } | undefined;
  try {
    const q = await addQuestion(s, id, body?.data === undefined ? undefined : parseQuestionData(body.data));
    return q ? json(q, 201) : error(404, "Вікторину не знайдено");
  } catch (e) {
    if (e instanceof ValidationError) return error(400, e.message);
    throw e;
  }
}
