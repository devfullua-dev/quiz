import { NextResponse } from "next/server";
import { copyQuiz } from "@/lib/domain/quizzes";
import { createKey, error, intId, json, readJson, seeOther } from "@/lib/http";
import { sessionFromRequest } from "@/lib/session";

/** Copy a public quiz into the host's own quizzes. Form post -> redirect to the copy's editor. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
  const s = sessionFromRequest(req);
  if (!s) return isJson ? error(401, "Потрібен вхід ведучого") : seeOther("/login");
  const id = intId((await ctx.params).id);
  if (!id) return error(404, "Вікторину не знайдено");
  const body = isJson ? await readJson(req) : Object.fromEntries((await req.formData()).entries());
  const r = await copyQuiz(s, id, createKey((body as { key?: unknown } | undefined)?.key));
  if (!r.ok) return r.reason === "forbidden" ? error(403, "Копіювати можна лише публічні вікторини") : error(404, "Вікторину не знайдено");
  return isJson ? json({ id: r.quizId }, 201) : seeOther(`/quiz/${r.quizId}/edit`);
}
