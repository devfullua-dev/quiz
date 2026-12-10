import { randomInt } from "node:crypto";
import { db, isUniqueViolation, type Q } from "../db";
import { log } from "../log";
import type { HostSession } from "../session";
import { validateQuestion, type QuestionDef } from "./questions";

/**
 * Creating a game freezes the quiz: its questions are COPIED into game_questions inside the same
 * transaction that creates the game. The running game reads only that snapshot, so later edits
 * of the template (or its deletion) never change a game that has already been created.
 */
export type CreateGameResult =
  | { ok: true; gameId: number; code: string }
  | { ok: false; reason: "not_found" | "empty" | "invalid"; problems?: { position: number; errors: string[] }[] };

const CODE_ATTEMPTS = 8;

/**
 * Items of an `order` question are shown to participants shuffled — never in the correct order
 * (the editor stores them in the correct order). The answer key is remapped to display indexes.
 */
export function displayOrder(kind: QuestionDef["kind"], options: string[], correct: QuestionDef["correct"]): { options: string[]; correct: QuestionDef["correct"] } {
  if (kind !== "order" || !Array.isArray(correct) || options.length < 2) return { options, correct };
  const n = options.length;
  for (let attempt = 0; attempt < 20; attempt++) {
    const perm = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = randomInt(0, i + 1);
      [perm[i], perm[j]] = [perm[j] as number, perm[i] as number];
    }
    const remapped = correct.map((orig) => perm.indexOf(orig));
    if (remapped.some((d, i) => d !== i)) return { options: perm.map((i) => options[i] as string), correct: remapped };
  }
  return { options: [...options].reverse(), correct: correct.map((orig) => n - 1 - orig) };
}

export function randomGameCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export async function createGameFromQuiz(s: HostSession, quizId: number): Promise<CreateGameResult> {
  for (let attempt = 1; attempt <= CODE_ATTEMPTS; attempt++) {
    const code = randomGameCode();
    try {
      return await db.tx("games.create", (q) => createInTx(q, s, quizId, code));
    } catch (e) {
      // The 6-digit code collided with another active game: retry with a new code.
      if (isUniqueViolation(e)) {
        log.info("game.code_collision", { attempt });
        continue;
      }
      throw e;
    }
  }
  throw new Error("Не вдалося підібрати вільний код гри");
}

async function createInTx(q: Q, s: HostSession, quizId: number, code: string): Promise<CreateGameResult> {
  // FOR SHARE: an autosave committing at this very moment is either fully in or fully out of the snapshot.
  const rows = await q.read<{ title: string; position: number; kind: QuestionDef["kind"]; text: string; options: string[]; correct: QuestionDef["correct"]; time_limit_sec: number; image_url: string | null }>(
    "games.create_source",
    `SELECT z.title, q.position, q.kind, q.text, q.options, q.correct, q.time_limit_sec, q.image_url
     FROM quizzes z LEFT JOIN questions q ON q.quiz_id = z.id
     WHERE z.id = $1 AND z.owner_id = $2 ORDER BY q.position FOR SHARE OF z`,
    [quizId, s.hostId],
  );
  if (rows.length === 0) return { ok: false, reason: "not_found" };
  const questions = rows.filter((r) => r.kind !== null);
  if (questions.length === 0) return { ok: false, reason: "empty" };
  const problems = questions
    .map((r) => ({ position: r.position, errors: validateQuestion({ kind: r.kind, text: r.text, options: r.options, correct: r.correct, timeLimitSec: r.time_limit_sec, imageUrl: r.image_url }) }))
    .filter((p) => p.errors.length > 0);
  if (problems.length > 0) return { ok: false, reason: "invalid", problems };

  const snapshot = questions.map((r, idx) => {
    const shown = displayOrder(r.kind, r.options, r.correct);
    return { idx, kind: r.kind, text: r.text, options: shown.options, correct: shown.correct, time_limit_sec: r.time_limit_sec, image_url: r.image_url };
  });
  const ins = await q.write<{ id: number }>(
    "games.create_insert",
    `WITH g AS (
       INSERT INTO games (quiz_id, host_id, title, code, question_count)
       VALUES ($1, $2, $3, $4, $5) RETURNING id
     ), snap AS (
       INSERT INTO game_questions (game_id, idx, kind, text, options, correct, time_limit_sec, image_url)
       SELECT g.id, x.idx, x.kind::question_kind, x.text, x.options, x.correct, x.time_limit_sec, x.image_url
       FROM g, jsonb_to_recordset($6::jsonb) AS x(idx int, kind text, text text, options jsonb, correct jsonb, time_limit_sec int, image_url text)
     )
     SELECT id FROM g`,
    [quizId, s.hostId, rows[0]?.title ?? "", code, questions.length, JSON.stringify(snapshot)],
  );
  const gameId = ins[0]?.id as number;
  log.info("game.created", { host: s.hostId, quiz: quizId, game: gameId, questions: questions.length });
  return { ok: true, gameId, code };
}
