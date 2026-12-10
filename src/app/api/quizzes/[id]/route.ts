import { NextResponse } from "next/server";
import { quizAccess } from "@/lib/domain/access";
import { getQuizForEditor, parseMeta, saveMeta, ValidationError } from "@/lib/domain/quizzes";
import { error, intId, json, readJson, requireHostApi } from "@/lib/http";

type Ctx = { params: Promise<{ id: string }> };

/** Editor data (owner only). Polled by open editor tabs to pick up changes made elsewhere. */
export async function GET(req: Request, ctx: Ctx): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const id = intId((await ctx.params).id);
  if (!id) return error(404, "Вікторину не знайдено");
  const quiz = await getQuizForEditor(s.hostId, id);
  if (!quiz) {
    const a = await quizAccess(s, id, "write");
    return a === "forbidden" ? error(403, "Це не ваша вікторина") : error(404, "Вікторину не знайдено");
  }
  return json(quiz);
}

/** Autosave of title/topic: { baseVersion, title, topic } -> 200 | 409 { conflict }. */
export async function PATCH(req: Request, ctx: Ctx): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const id = intId((await ctx.params).id);
  const body = (await readJson(req)) as { baseVersion?: unknown } | undefined;
  const base = intId(body?.baseVersion);
  if (!id || !base) return error(400, "Потрібні id і baseVersion");
  try {
    const r = await saveMeta(s, id, base, parseMeta(body));
    if (r.ok) return json(r.value);
    return r.conflict ? json({ conflict: r.conflict }, 409) : error(404, "Вікторину не знайдено");
  } catch (e) {
    if (e instanceof ValidationError) return error(400, e.message);
    throw e;
  }
}
