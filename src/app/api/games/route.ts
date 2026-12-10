import { NextResponse } from "next/server";
import { createGameFromQuiz } from "@/lib/domain/games";
import { error, intId, json, readJson, requireHostApi, seeOther } from "@/lib/http";

/** Start a game from a quiz (snapshot of its questions). Form -> redirect to the host screen. */
export async function POST(req: Request): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
  const body = isJson ? await readJson(req) : Object.fromEntries((await req.formData()).entries());
  const quizId = intId((body as { quizId?: unknown } | undefined)?.quizId);
  if (!quizId) return error(400, "Потрібен quizId");
  const r = await createGameFromQuiz(s, quizId);
  if (!r.ok) {
    if (!isJson && r.reason !== "not_found") return seeOther(`/?cannotStart=${quizId}`);
    return error(r.reason === "not_found" ? 404 : 422, r.reason === "not_found" ? "Вікторину не знайдено" : "Є незавершені питання", { problems: r.problems ?? [] });
  }
  return isJson ? json({ gameId: r.gameId, code: r.code }, 201) : seeOther(`/host/${r.gameId}`);
}
