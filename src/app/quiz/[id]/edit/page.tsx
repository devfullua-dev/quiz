import { notFound } from "next/navigation";
import { requireHost } from "@/lib/auth";
import { quizAccess } from "@/lib/domain/access";
import { getQuizForEditor } from "@/lib/domain/quizzes";
import { intId } from "@/lib/http";
import { Nav } from "../../../nav";
import { QuizEditor } from "./editor";

export const dynamic = "force-dynamic";

export default async function EditQuizPage({ params }: { params: Promise<{ id: string }> }) {
  const host = await requireHost();
  const id = intId((await params).id);
  if (!id) notFound();
  const quiz = await getQuizForEditor(host.hostId, id);
  if (!quiz) {
    const access = await quizAccess(host, id, "write");
    if (access === "forbidden") {
      return (
        <>
          <Nav host={host} />
          <main>
            <h1>Немає доступу</h1>
            <p>Це вікторина іншого ведучого. Публічні вікторини можна скопіювати на сторінці «Публічні».</p>
          </main>
        </>
      );
    }
    notFound();
  }
  return (
    <>
      <Nav host={host} />
      <main className="wide">
        <QuizEditor initial={quiz} />
      </main>
    </>
  );
}
