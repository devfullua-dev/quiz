import { randomUUID } from "node:crypto";
import Link from "next/link";
import { requireHost } from "@/lib/auth";
import { listMyQuizzes } from "@/lib/domain/quizzes";
import { listMyGames } from "@/lib/domain/report";
import { Nav } from "./nav";

export const dynamic = "force-dynamic";

const dateFmt = new Intl.DateTimeFormat("uk-UA", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Kyiv" });
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** Default CSV period: the last 12 months (server render, per request). */
function lastYear(): { from: string; to: string } {
  const now = Date.now();
  return { from: isoDay(now - 365 * 86_400_000), to: isoDay(now) };
}

export default async function HomePage({ searchParams }: { searchParams: Promise<{ cannotStart?: string }> }) {
  const host = await requireHost();
  const [quizzes, games] = await Promise.all([listMyQuizzes(host.hostId), listMyGames(host.hostId)]);
  const cannotStart = Number((await searchParams).cannotStart ?? 0);
  const period = lastYear();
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
        {cannotStart ? <p className="warn" role="alert">Гру не запущено: у вікторині є незавершені питання.</p> : null}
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
                <div className="row">
                  <Link className="btn" href={`/quiz/${q.id}/edit`}>Редагувати</Link>
                  {q.invalidCount === 0 && q.questionCount > 0 ? (
                    <form method="post" action="/api/games">
                      <input type="hidden" name="quizId" value={q.id} />
                      <button className="btn primary" type="submit">Запустити гру</button>
                    </form>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}

        <h2 className="section-title">Мої ігри</h2>
        {/* All answers of all my games in a period, historical ones included (streamed CSV). */}
        <form method="get" action="/api/games/csv" className="row" data-testid="csv-period">
          <label>
            З <input type="date" name="from" required defaultValue={period.from} />
          </label>
          <label>
            по <input type="date" name="to" required defaultValue={period.to} />
          </label>
          <button type="submit" className="btn">Усі відповіді за період (CSV)</button>
        </form>
        {games.length === 0 ? <p className="muted">Ігор ще не було.</p> : null}
        <table className="table" data-testid="my-games">
          <tbody>
            {games.map((g) => (
              <tr key={g.id}>
                <td>{g.title || "Без назви"}</td>
                <td className="muted">{dateFmt.format(new Date(g.createdAt))}</td>
                <td>{g.players} учасн.</td>
                <td>{g.status === "finished" ? "завершена" : <strong>триває · код {g.code}</strong>}</td>
                <td>
                  {g.status === "finished" ? <Link href={`/games/${g.id}`}>Звіт</Link> : <Link href={`/host/${g.id}`}>Пульт</Link>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </main>
    </>
  );
}
