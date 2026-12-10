import { NextResponse } from "next/server";
import { deleteQuestion, parseQuestionData, saveQuestion, ValidationError } from "@/lib/domain/quizzes";
import { error, intId, json, readJson, requireHostApi } from "@/lib/http";

type Ctx = { params: Promise<{ id: string; qid: string }> };

/**
 * Autosave of one question: { baseVersion, data } -> 200 ServerQuestion
 * | 409 { conflict: ServerQuestion | null } (changed / deleted in another tab).
 * Also used with `fetch(..., { keepalive: true })` when the tab is being closed.
 */
export async function PUT(req: Request, ctx: Ctx): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const p = await ctx.params;
  const quizId = intId(p.id);
  const qid = intId(p.qid);
  const body = (await readJson(req)) as { baseVersion?: unknown; data?: unknown } | undefined;
  const base = intId(body?.baseVersion);
  if (!quizId || !qid || !base) return error(400, "Потрібні id і baseVersion");
  try {
    const r = await saveQuestion(s, quizId, qid, base, parseQuestionData(body?.data));
    return r.ok ? json(r.value) : json({ conflict: r.conflict }, 409);
  } catch (e) {
    if (e instanceof ValidationError) return error(400, e.message);
    throw e;
  }
}

/** DELETE ?baseVersion=N -> 200 | 409 { conflict } if the question changed since N. */
export async function DELETE(req: Request, ctx: Ctx): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const p = await ctx.params;
  const quizId = intId(p.id);
  const qid = intId(p.qid);
  const base = intId(new URL(req.url).searchParams.get("baseVersion"));
  if (!quizId || !qid || !base) return error(400, "Потрібні id і baseVersion");
  const r = await deleteQuestion(s, quizId, qid, base);
  return r.ok ? json({ ok: true }) : json({ conflict: r.conflict }, 409);
}
