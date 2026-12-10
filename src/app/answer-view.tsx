import type { RevealedAnswer } from "@/lib/domain/engine";
import type { QuestionKind } from "@/lib/domain/questions";

/** The correct answer as text, for the host console and the phone after a question ends. */
export function AnswerText({ answer, options, kind }: { answer: RevealedAnswer; options: string[]; kind: QuestionKind }) {
  if (answer.kind === "number") {
    return (
      <span>
        {answer.value}
        {answer.tolerance > 0 ? ` (±${answer.tolerance})` : ""}
      </span>
    );
  }
  return <span>{answer.indexes.map((i) => options[i] ?? "?").join(kind === "order" ? " → " : ", ")}</span>;
}

export const KIND_LABEL: Record<QuestionKind, string> = { single: "Один варіант", multi: "Кілька варіантів", number: "Число", order: "Порядок" };
