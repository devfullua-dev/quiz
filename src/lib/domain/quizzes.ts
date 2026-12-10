import { db, isUniqueViolation, type Q } from "../db";
import type { QuestionData, QuizMeta, SaveResult, ServerMeta, ServerQuestion, ServerQuiz } from "../editor/types";
import { newQuestionData } from "../editor/types";
import { log } from "../log";
import type { HostSession } from "../session";
import { TIME_LIMIT_MAX, TIME_LIMIT_MIN, validateQuestion, type QuestionKind } from "./questions";

/**
 * Quiz templates: list, editor data, autosave with optimistic concurrency, copy.
 *
 * Concurrency model (two tabs / two devices): every question and the quiz meta carry a
 * `version`. A save names the version it was based on; the UPDATE matches only that version
 * (`WHERE version = $base`) and bumps it. A stale save changes nothing and gets the current
 * server copy back as a conflict, so an edit is never silently lost — the author picks
 * which copy to keep. Different questions never conflict with each other.
 */
export class ValidationError extends Error {}

const KINDS: readonly QuestionKind[] = ["single", "multi", "number", "order"];
const MAX_OPTIONS = 6;
const IMAGE_URL = /^\/api\/images\/[0-9a-f-]{36}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Structural sanitation of an autosaved draft. Drafts may be unfinished (empty text, no correct
 * option yet) — that is shown in the editor and blocks starting a game, but must not lose input.
 */
export function parseQuestionData(input: unknown): QuestionData {
  if (!isRecord(input)) throw new ValidationError("Очікується об'єкт питання");
  const kind = input.kind;
  if (typeof kind !== "string" || !KINDS.includes(kind as QuestionKind)) throw new ValidationError("Невідомий тип питання");
  const text = input.text;
  if (typeof text !== "string" || text.length > 500) throw new ValidationError("Текст питання: до 500 символів");
  const optionsRaw = input.options;
  if (!Array.isArray(optionsRaw) || optionsRaw.length > MAX_OPTIONS || !optionsRaw.every((o) => typeof o === "string" && o.length <= 200)) {
    throw new ValidationError("Варіанти: до 6 рядків по 200 символів");
  }
  const options = optionsRaw as string[];
  const t = input.timeLimitSec;
  if (typeof t !== "number" || !Number.isInteger(t) || t < TIME_LIMIT_MIN || t > TIME_LIMIT_MAX) {
    throw new ValidationError(`Час: від ${TIME_LIMIT_MIN} до ${TIME_LIMIT_MAX} с`);
  }
  const img = input.imageUrl;
  if (img !== null && img !== undefined && (typeof img !== "string" || !IMAGE_URL.test(img))) throw new ValidationError("Некоректна картинка");
  const c = input.correct;
  let correct: QuestionData["correct"];
  if (kind === "number") {
    if (!isRecord(c) || typeof c.value !== "number" || !Number.isFinite(c.value) || typeof c.tolerance !== "number" || !(c.tolerance >= 0) || !Number.isFinite(c.tolerance)) {
      throw new ValidationError("Число: потрібні значення і допуск");
    }
    correct = { value: c.value, tolerance: c.tolerance };
  } else {
    if (!Array.isArray(c) || !c.every((i) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < options.length)) {
      throw new ValidationError("Правильна відповідь має посилатися на варіанти");
    }
    correct = [...new Set(c as number[])];
  }
  return { kind: kind as QuestionKind, text, options, correct, timeLimitSec: t, imageUrl: typeof img === "string" ? img : null };
}

export function parseMeta(input: unknown): QuizMeta {
  if (!isRecord(input)) throw new ValidationError("Очікується об'єкт");
  const { title, topic } = input;
  if (typeof title !== "string" || title.length > 200) throw new ValidationError("Назва: до 200 символів");
  if (typeof topic !== "string" || topic.length > 100) throw new ValidationError("Тема: до 100 символів");
  return { title, topic };
}

// ------------------------------------------------------------------ rows

interface QuestionRow {
  id: number;
  version: number;
  position: number;
  kind: QuestionKind;
  text: string;
  options: string[];
  correct: QuestionData["correct"];
  time_limit_sec: number;
  image_url: string | null;
}
const Q_COLS = "id, version, position, kind, text, options, correct, time_limit_sec, image_url";

function toQuestion(r: QuestionRow): ServerQuestion {
  return { id: r.id, version: r.version, position: r.position, kind: r.kind, text: r.text, options: r.options, correct: r.correct, timeLimitSec: r.time_limit_sec, imageUrl: r.image_url };
}

// ------------------------------------------------------------------ queries

export interface MyQuiz {
  id: number;
  title: string;
  topic: string;
  questionCount: number;
  invalidCount: number;
  updatedAt: string;
  copiedFrom: number | null;
}

export async function listMyQuizzes(hostId: number): Promise<MyQuiz[]> {
  const rows = await db.read<{ id: number; title: string; topic: string; updated_at: Date; copied_from: number | null; questions: QuestionRow[] | null }>(
    "quizzes.list_mine",
    `SELECT z.id, z.title, z.topic, z.updated_at, z.copied_from,
            (SELECT json_agg(json_build_object('kind', q.kind, 'text', q.text, 'options', q.options, 'correct', q.correct, 'time_limit_sec', q.time_limit_sec))
               FROM questions q WHERE q.quiz_id = z.id) AS questions
     FROM quizzes z WHERE z.owner_id = $1 ORDER BY z.updated_at DESC, z.id DESC`,
    [hostId],
  );
  return rows.map((r) => {
    const qs = r.questions ?? [];
    const invalid = qs.filter((q) => validateQuestion({ kind: q.kind, text: q.text, options: q.options, correct: q.correct, timeLimitSec: q.time_limit_sec, imageUrl: null }).length > 0).length;
    return { id: r.id, title: r.title, topic: r.topic, questionCount: qs.length, invalidCount: invalid, updatedAt: r.updated_at.toISOString(), copiedFrom: r.copied_from };
  });
}

/** Full quiz for its owner's editor (contains answer keys — never use for public pages). */
export async function getQuizForEditor(hostId: number, quizId: number): Promise<ServerQuiz | null> {
  const rows = await db.read<{ id: number; title: string; topic: string; version: number; questions: QuestionRow[] | null }>(
    "quizzes.get_editor",
    `SELECT z.id, z.title, z.topic, z.version,
            (SELECT json_agg(json_build_object('id', q.id, 'version', q.version, 'position', q.position, 'kind', q.kind, 'text', q.text,
                     'options', q.options, 'correct', q.correct, 'time_limit_sec', q.time_limit_sec, 'image_url', q.image_url) ORDER BY q.position)
               FROM questions q WHERE q.quiz_id = z.id) AS questions
     FROM quizzes z WHERE z.id = $1 AND z.owner_id = $2`,
    [quizId, hostId],
  );
  const r = rows[0];
  if (!r) return null;
  return { id: r.id, meta: { title: r.title, topic: r.topic, version: r.version }, questions: (r.questions ?? []).map(toQuestion) };
}

/** Public card for /explore: question texts only — no options order hints, no answer keys. */
export interface PublicQuizCard {
  id: number;
  title: string;
  topic: string;
  questionCount: number;
  preview: { text: string; kind: QuestionKind; options: string[] }[];
}

function likePattern(q: string): string {
  return `%${q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

export async function searchPublicQuizzes(q: string, topic: string): Promise<PublicQuizCard[]> {
  const query = q.trim().slice(0, 100);
  const rows = await db.read<{ id: number; title: string; topic: string; n: number; preview: { text: string; kind: QuestionKind; options: string[] }[] | null }>(
    "quizzes.search_public",
    `SELECT z.id, z.title, z.topic,
            (SELECT count(*)::int FROM questions q WHERE q.quiz_id = z.id) AS n,
            (SELECT json_agg(json_build_object('text', q.text, 'kind', q.kind, 'options', q.options) ORDER BY q.position)
               FROM (SELECT * FROM questions q WHERE q.quiz_id = z.id ORDER BY q.position LIMIT 3) q) AS preview
     FROM quizzes z
     WHERE z.is_public
       AND ($1 = '' OR lower(z.title) LIKE $2 OR lower(z.topic) LIKE $2)
       AND ($3 = '' OR z.topic = $3)
     ORDER BY z.title LIMIT 50`,
    [query, likePattern(query), topic.trim().slice(0, 100)],
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    topic: r.topic,
    questionCount: r.n,
    // Explicit whitelist of fields. `order` items are shown alphabetically: the stored order
    // may be the correct order, which would give the answer away.
    preview: (r.preview ?? []).map((p) => ({
      text: p.text,
      kind: p.kind,
      options: p.kind === "order" ? [...p.options].sort((a, b) => a.localeCompare(b, "uk")) : p.kind === "number" ? [] : p.options,
    })),
  }));
}

export async function listPublicTopics(): Promise<string[]> {
  const rows = await db.read<{ topic: string }>("quizzes.public_topics", "SELECT DISTINCT topic FROM quizzes WHERE is_public AND topic <> '' ORDER BY topic");
  return rows.map((r) => r.topic);
}

// ------------------------------------------------------------------ mutations

/** Create an empty quiz with one blank question. `createKey` makes a double submit create one quiz. */
export async function createQuiz(s: HostSession, createKey: string | null): Promise<number> {
  const q0 = newQuestionData();
  try {
    const rows = await db.write<{ id: number }>(
      "quizzes.create",
      `WITH z AS (INSERT INTO quizzes (owner_id, title, topic, create_key) VALUES ($1, 'Нова вікторина', '', $2) RETURNING id)
       INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec)
       SELECT z.id, 0, $3::question_kind, $4, $5::jsonb, $6::jsonb, $7 FROM z RETURNING quiz_id AS id`,
      [s.hostId, createKey, q0.kind, q0.text, JSON.stringify(q0.options), JSON.stringify(q0.correct), q0.timeLimitSec],
    );
    const id = rows[0]?.id as number;
    log.info("quiz.created", { host: s.hostId, quiz: id });
    return id;
  } catch (e) {
    if (createKey && isUniqueViolation(e)) return existingByKey(s.hostId, createKey);
    throw e;
  }
}

async function existingByKey(hostId: number, key: string): Promise<number> {
  const rows = await db.read<{ id: number }>("quizzes.by_create_key", "SELECT id FROM quizzes WHERE owner_id = $1 AND create_key = $2", [hostId, key]);
  return rows[0]?.id as number;
}

export type CopyResult = { ok: true; quizId: number } | { ok: false; reason: "not_found" | "forbidden" };

/** Copy a public (or own) quiz into the host's quizzes: one transaction, two writes. */
export async function copyQuiz(s: HostSession, sourceId: number, createKey: string | null): Promise<CopyResult> {
  try {
    return await db.tx("quizzes.copy", async (q: Q) => {
      const src = await q.read<{ owner_id: number | null; is_public: boolean }>("quizzes.copy_source", "SELECT owner_id, is_public FROM quizzes WHERE id = $1", [sourceId]);
      const z = src[0];
      if (!z) return { ok: false, reason: "not_found" } as const;
      if (!z.is_public && z.owner_id !== s.hostId) {
        log.warn("access.denied", { resource: "quiz", id: sourceId, mode: "copy", host: s.hostId, sid: s.sid });
        return { ok: false, reason: "forbidden" } as const;
      }
      const ins = await q.write<{ id: number }>(
        "quizzes.copy_insert",
        `WITH z AS (
           INSERT INTO quizzes (owner_id, title, topic, is_public, copied_from, create_key)
           SELECT $1, title, topic, false, id, $3 FROM quizzes WHERE id = $2 RETURNING id
         ), qs AS (
           INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec, image_url)
           SELECT z.id, q.position, q.kind, q.text, q.options, q.correct, q.time_limit_sec, q.image_url FROM questions q, z WHERE q.quiz_id = $2
         )
         SELECT id FROM z`,
        [s.hostId, sourceId, createKey],
      );
      const id = ins[0]?.id as number;
      log.info("quiz.copied", { host: s.hostId, from: sourceId, quiz: id });
      return { ok: true, quizId: id } as const;
    });
  } catch (e) {
    if (createKey && isUniqueViolation(e)) return { ok: true, quizId: await existingByKey(s.hostId, createKey) };
    throw e;
  }
}

/** Autosave of one question. Returns the server copy on a version conflict (null if deleted). */
export async function saveQuestion(s: HostSession, quizId: number, questionId: number, baseVersion: number, data: QuestionData): Promise<SaveResult<ServerQuestion>> {
  const rows = await db.write<QuestionRow & { applied: boolean }>(
    "questions.save",
    `WITH u AS (
       UPDATE questions q SET kind = $5::question_kind, text = $6, options = $7::jsonb, correct = $8::jsonb, time_limit_sec = $9, image_url = $10,
              version = q.version + 1, updated_at = now()
       FROM quizzes z
       WHERE q.id = $3 AND q.quiz_id = $2 AND z.id = q.quiz_id AND z.owner_id = $1 AND q.version = $4
       RETURNING q.${Q_COLS.split(", ").join(", q.")}
     ), touch AS (
       UPDATE quizzes SET updated_at = now() WHERE id = $2 AND EXISTS (SELECT 1 FROM u)
     )
     SELECT u.*, true AS applied FROM u
     UNION ALL
     SELECT q.${Q_COLS.split(", ").join(", q.")}, false AS applied FROM questions q JOIN quizzes z ON z.id = q.quiz_id
     WHERE q.id = $3 AND q.quiz_id = $2 AND z.owner_id = $1 AND NOT EXISTS (SELECT 1 FROM u)`,
    [s.hostId, quizId, questionId, baseVersion, data.kind, data.text, JSON.stringify(data.options), JSON.stringify(data.correct), data.timeLimitSec, data.imageUrl],
  );
  const r = rows[0];
  if (!r) {
    log.info("question.save_conflict", { host: s.hostId, quiz: quizId, question: questionId, base: baseVersion, server: "deleted" });
    return { ok: false, conflict: null };
  }
  if (!r.applied) {
    log.info("question.save_conflict", { host: s.hostId, quiz: quizId, question: questionId, base: baseVersion, server: r.version });
    return { ok: false, conflict: toQuestion(r) };
  }
  return { ok: true, value: toQuestion(r) };
}

export async function saveMeta(s: HostSession, quizId: number, baseVersion: number, meta: QuizMeta): Promise<SaveResult<ServerMeta>> {
  const rows = await db.write<{ title: string; topic: string; version: number; applied: boolean }>(
    "quizzes.save_meta",
    `WITH u AS (
       UPDATE quizzes SET title = $4, topic = $5, version = version + 1, updated_at = now()
       WHERE id = $2 AND owner_id = $1 AND version = $3 RETURNING title, topic, version
     )
     SELECT title, topic, version, true AS applied FROM u
     UNION ALL
     SELECT title, topic, version, false FROM quizzes WHERE id = $2 AND owner_id = $1 AND NOT EXISTS (SELECT 1 FROM u)`,
    [s.hostId, quizId, baseVersion, meta.title, meta.topic],
  );
  const r = rows[0];
  if (!r) return { ok: false, conflict: null };
  const value = { title: r.title, topic: r.topic, version: r.version };
  if (!r.applied) log.info("quiz.meta_conflict", { host: s.hostId, quiz: quizId, base: baseVersion, server: r.version });
  return r.applied ? { ok: true, value } : { ok: false, conflict: value };
}

export async function addQuestion(s: HostSession, quizId: number, data: QuestionData = newQuestionData()): Promise<ServerQuestion | null> {
  const rows = await db.write<QuestionRow>(
    "questions.add",
    `INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec, image_url)
     SELECT z.id, coalesce((SELECT max(position) + 1 FROM questions WHERE quiz_id = z.id), 0), $3::question_kind, $4, $5::jsonb, $6::jsonb, $7, $8
     FROM quizzes z WHERE z.id = $2 AND z.owner_id = $1
     RETURNING ${Q_COLS}`,
    [s.hostId, quizId, data.kind, data.text, JSON.stringify(data.options), JSON.stringify(data.correct), data.timeLimitSec, data.imageUrl],
  );
  return rows[0] ? toQuestion(rows[0]) : null;
}

/**
 * Delete only if nobody changed the question since `baseVersion`; otherwise return the newer
 * server copy as a conflict. Deleting an already deleted question is a no-op success.
 */
export async function deleteQuestion(
  s: HostSession, quizId: number, questionId: number, baseVersion: number,
): Promise<{ ok: true } | { ok: false; conflict: ServerQuestion }> {
  const rows = await db.write<QuestionRow>(
    "questions.delete",
    `WITH d AS (
       DELETE FROM questions q USING quizzes z
       WHERE q.id = $3 AND q.quiz_id = $2 AND z.id = q.quiz_id AND z.owner_id = $1 AND q.version = $4 RETURNING q.id
     )
     SELECT q.${Q_COLS.split(", ").join(", q.")} FROM questions q JOIN quizzes z ON z.id = q.quiz_id
     WHERE q.id = $3 AND q.quiz_id = $2 AND z.owner_id = $1 AND NOT EXISTS (SELECT 1 FROM d)`,
    [s.hostId, quizId, questionId, baseVersion],
  );
  const r = rows[0];
  if (r) {
    log.info("question.delete_conflict", { host: s.hostId, quiz: quizId, question: questionId, base: baseVersion, server: r.version });
    return { ok: false, conflict: toQuestion(r) };
  }
  return { ok: true };
}

/** Reorder: positions only (does not touch question versions, so it never conflicts with text edits). */
export async function reorderQuestions(s: HostSession, quizId: number, ids: number[]): Promise<boolean> {
  if (ids.length === 0 || new Set(ids).size !== ids.length) return false;
  try {
    // Positions are UNIQUE DEFERRABLE: a list that skips or repeats a question fails as a whole.
    const rows = await db.write<{ id: number }>(
      "questions.reorder",
      `UPDATE questions q SET position = (x.pos - 1)::int
       FROM unnest($3::int[]) WITH ORDINALITY AS x(id, pos), quizzes z
       WHERE q.id = x.id AND q.quiz_id = $2 AND z.id = $2 AND z.owner_id = $1
         AND (SELECT count(*) FROM questions WHERE quiz_id = $2) = cardinality($3::int[])
       RETURNING q.id`,
      [s.hostId, quizId, ids],
    );
    return rows.length === ids.length;
  } catch (e) {
    if (isUniqueViolation(e)) return false;
    throw e;
  }
}
