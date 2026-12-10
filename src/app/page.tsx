import { randomUUID } from "node:crypto";
import Link from "next/link";
import { requireHost } from "@/lib/auth";
import { listMyQuizzes } from "@/lib/domain/quizzes";
import { Nav } from "./nav";

export const dynamic = "force-dynamic";

const dateFmt = new Intl.DateTimeFormat("uk-UA", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Kyiv" });

export default async function HomePage() {
  const host = await requireHost();
  const quizzes = await listMyQuizzes(host.hostId);
  return (
    <>
      <Nav host={host} />
      <main>
        <header className="top">
          <div>
            <h1>Мої вікторини</h1>
            <p className="muted">Зміни в редакторі зберігаються автоматично.</p>
          </div>
          <form method="post" action="/api/quizzes">
            <input type="hidden" name="key" value={randomUUID()} />
            <button className="btn primary" type="submit">+ Нова вікторина</button>
          </form>
        </header>
        {quizzes.length === 0 ? (
          <p>
            Поки що порожньо. Створіть вікторину або <Link href="/explore">скопіюйте публічну</Link>.
          </p>
        ) : (
          <ul className="cards">
            {quizzes.map((q) => (
              <li key={q.id} className="card">
                <div className="card-head">
                  <h2><Link href={`/quiz/${q.id}/edit`}>{q.title || "Без назви"}</Link></h2>
                  {q.topic ? <span className="tag">{q.topic}</span> : null}
                </div>
                <p className="muted">
                  {q.questionCount} питань · змінено {dateFmt.format(new Date(q.updatedAt))}
                  {q.copiedFrom ? " · копія публічної" : ""}
                </p>
                {q.invalidCount > 0 ? <p className="warn">Незавершених питань: {q.invalidCount} — гру не можна запустити, доки їх не виправлено.</p> : null}
                <Link className="btn" href={`/quiz/${q.id}/edit`}>Редагувати</Link>
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}
