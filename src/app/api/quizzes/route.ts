import { NextResponse } from "next/server";
import { createQuiz } from "@/lib/domain/quizzes";
import { createKey, json, readJson, requireHostApi, seeOther } from "@/lib/http";

/** Create an empty quiz. Form post -> redirect to its editor; JSON -> { id }. */
export async function POST(req: Request): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
  const body = isJson ? await readJson(req) : Object.fromEntries((await req.formData()).entries());
  const key = createKey((body as { key?: unknown } | undefined)?.key);
  const id = await createQuiz(s, key);
  return isJson ? json({ id }, 201) : seeOther(`/quiz/${id}/edit`);
}
