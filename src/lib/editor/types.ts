import type { CorrectKey, QuestionKind } from "../domain/questions";

/** Editable content of one question (what autosave sends). Shared by the server and the editor. */
export interface QuestionData {
  kind: QuestionKind;
  text: string;
  options: string[];
  correct: CorrectKey;
  timeLimitSec: number;
  imageUrl: string | null;
}

export interface ServerQuestion extends QuestionData {
  id: number;
  version: number;
  position: number;
}

export interface QuizMeta {
  title: string;
  topic: string;
}

export interface ServerMeta extends QuizMeta {
  version: number;
}

export interface ServerQuiz {
  id: number;
  meta: ServerMeta;
  questions: ServerQuestion[];
}

/** Optimistic concurrency outcome: `conflict` = the server copy that won (null = deleted there). */
export type SaveResult<T> = { ok: true; value: T } | { ok: false; conflict: T | null };

/** Defaults when the author switches a question's kind (keeps text, time and picture). */
export function switchKind(q: QuestionData, kind: QuestionKind): QuestionData {
  if (kind === q.kind) return q;
  const base = { text: q.text, timeLimitSec: q.timeLimitSec, imageUrl: q.imageUrl, kind };
  const opts = q.options.length ? q.options : ["", ""];
  switch (kind) {
    case "single":
      return { ...base, options: opts.slice(0, 4).concat(opts.length < 2 ? [""] : []), correct: [0] };
    case "multi":
      return { ...base, options: opts.slice(0, 6).concat(opts.length < 2 ? [""] : []), correct: [0] };
    case "order": {
      const o = opts.slice(0, 5);
      while (o.length < 3) o.push("");
      return { ...base, options: o, correct: o.map((_, i) => i) };
    }
    case "number":
      return { ...base, options: [], correct: { value: 0, tolerance: 0 } };
  }
}

export function newQuestionData(): QuestionData {
  return { kind: "single", text: "", options: ["", ""], correct: [0], timeLimitSec: 20, imageUrl: null };
}
