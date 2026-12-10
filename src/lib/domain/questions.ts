/**
 * Question model shared by the editor, the game engine, the seed and the bot simulator.
 * Pure functions only (no I/O), so they are trivially testable and usable on both sides.
 */
export type QuestionKind = "single" | "multi" | "number" | "order";

export interface NumberKey {
  value: number;
  tolerance: number;
}

export type CorrectKey = number[] | NumberKey;

export interface QuestionDef {
  kind: QuestionKind;
  text: string;
  options: string[];
  correct: CorrectKey;
  timeLimitSec: number;
  imageUrl: string | null;
}

/** What a participant sends. `number` -> numeric guess; others -> option indexes. */
export type AnswerPayload = { kind: "choice"; indexes: number[] } | { kind: "number"; value: number };

export const TIME_LIMIT_MIN = 5;
export const TIME_LIMIT_MAX = 120;

export function isNumberKey(c: CorrectKey): c is NumberKey {
  return !Array.isArray(c);
}

/** Returns a list of human-readable problems; empty list = valid question. */
export function validateQuestion(q: QuestionDef): string[] {
  const errs: string[] = [];
  if (!q.text.trim()) errs.push("Порожній текст питання");
  if (!Number.isInteger(q.timeLimitSec) || q.timeLimitSec < TIME_LIMIT_MIN || q.timeLimitSec > TIME_LIMIT_MAX) {
    errs.push(`Час має бути від ${TIME_LIMIT_MIN} до ${TIME_LIMIT_MAX} с`);
  }
  const n = q.options.length;
  const inRange = (i: number) => Number.isInteger(i) && i >= 0 && i < n;
  switch (q.kind) {
    case "single":
      if (n < 2 || n > 4) errs.push("Один варіант: від 2 до 4 варіантів");
      if (isNumberKey(q.correct) || q.correct.length !== 1 || !q.correct.every(inRange)) errs.push("Один варіант: рівно одна правильна відповідь");
      break;
    case "multi":
      if (n < 2 || n > 6) errs.push("Кілька варіантів: від 2 до 6 варіантів");
      if (isNumberKey(q.correct) || q.correct.length < 1 || !q.correct.every(inRange) || new Set(q.correct).size !== q.correct.length) {
        errs.push("Кілька варіантів: хоча б одна правильна відповідь");
      }
      break;
    case "order":
      if (n < 3 || n > 5) errs.push("Порядок: від 3 до 5 пунктів");
      if (isNumberKey(q.correct) || q.correct.length !== n || new Set(q.correct).size !== n || !q.correct.every(inRange)) {
        errs.push("Порядок: правильна відповідь — перестановка всіх пунктів");
      }
      break;
    case "number":
      if (n !== 0) errs.push("Число: варіанти не потрібні");
      if (!isNumberKey(q.correct) || !Number.isFinite(q.correct.value) || !(q.correct.tolerance >= 0)) {
        errs.push("Число: потрібні значення і допуск >= 0");
      }
      break;
  }
  if (q.options.some((o) => !o.trim())) errs.push("Порожній варіант відповіді");
  return errs;
}

export interface Evaluation {
  correct: boolean;
  /** 1 = exact; for number questions decreases linearly to 0 at the tolerance edge. */
  closeness: number;
}

const sameSet = (a: number[], b: number[]) => a.length === b.length && new Set(a).size === a.length && a.every((x) => b.includes(x));

export function evaluate(q: Pick<QuestionDef, "kind" | "correct" | "options">, a: AnswerPayload): Evaluation {
  const wrong: Evaluation = { correct: false, closeness: 0 };
  if (q.kind === "number") {
    if (a.kind !== "number" || !isNumberKey(q.correct) || !Number.isFinite(a.value)) return wrong;
    const diff = Math.abs(a.value - q.correct.value);
    if (diff > q.correct.tolerance) return wrong;
    const closeness = q.correct.tolerance === 0 ? 1 : 1 - diff / (q.correct.tolerance + 1);
    return { correct: true, closeness };
  }
  if (a.kind !== "choice" || isNumberKey(q.correct)) return wrong;
  if (!a.indexes.every((i) => Number.isInteger(i) && i >= 0 && i < q.options.length)) return wrong;
  if (q.kind === "order") {
    const ok = a.indexes.length === q.correct.length && a.indexes.every((v, i) => v === (q.correct as number[])[i]);
    return ok ? { correct: true, closeness: 1 } : wrong;
  }
  // single / multi: exact set match
  return sameSet(a.indexes, q.correct) ? { correct: true, closeness: 1 } : wrong;
}
