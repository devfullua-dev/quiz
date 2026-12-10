import type { AnswerPayload, QuestionDef } from "../lib/domain/questions";
import { int, shuffle, type Rand } from "../lib/rand";
import type { PublicQuestion } from "./contract";

type Keyed = Pick<QuestionDef, "kind" | "options" | "correct">;

/** An answer of the requested correctness, given the answer key (seed history, simulator oracle). */
export function makeAnswer(r: Rand, q: Keyed, wantCorrect: boolean): AnswerPayload {
  if (q.kind === "number") {
    const key = q.correct as { value: number; tolerance: number };
    if (wantCorrect) return { kind: "number", value: key.value + int(r, -key.tolerance, key.tolerance) };
    return { kind: "number", value: key.value + (r() < 0.5 ? -1 : 1) * int(r, key.tolerance + 1, key.tolerance + 40) };
  }
  const correct = q.correct as number[];
  if (wantCorrect) return { kind: "choice", indexes: [...correct] };
  const n = q.options.length;
  for (let attempt = 0; attempt < 10; attempt++) {
    let indexes: number[];
    if (q.kind === "single") indexes = [int(r, 0, n - 1)];
    else if (q.kind === "order") indexes = shuffle(r, correct);
    else indexes = Array.from({ length: n }, (_, i) => i).filter(() => r() < 0.5);
    if (indexes.length === 0) indexes = [0];
    const same =
      q.kind === "order"
        ? indexes.every((v, i) => v === correct[i])
        : indexes.length === correct.length && indexes.every((i) => correct.includes(i));
    if (!same) return { kind: "choice", indexes };
  }
  // Guaranteed-wrong fallback.
  if (q.kind === "order") return { kind: "choice", indexes: [...correct].reverse() };
  const all = Array.from({ length: n }, (_, i) => i);
  return { kind: "choice", indexes: correct.length === n ? [] : all };
}

/** An answer without knowing the key (what a real participant's guess looks like on the wire). */
export function guessAnswer(r: Rand, q: PublicQuestion): AnswerPayload {
  const n = q.options.length;
  switch (q.kind) {
    case "number":
      return { kind: "number", value: int(r, 0, 2000) };
    case "single":
      return { kind: "choice", indexes: [int(r, 0, Math.max(0, n - 1))] };
    case "order":
      return { kind: "choice", indexes: shuffle(r, Array.from({ length: n }, (_, i) => i)) };
    case "multi": {
      const picked = Array.from({ length: n }, (_, i) => i).filter(() => r() < 0.5);
      return { kind: "choice", indexes: picked.length ? picked : [int(r, 0, Math.max(0, n - 1))] };
    }
  }
}
