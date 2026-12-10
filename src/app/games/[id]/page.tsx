import Link from "next/link";
import { requireHost } from "@/lib/auth";
import { gameAccess } from "@/lib/domain/access";
import { gameReport } from "@/lib/domain/report";
import { intId } from "@/lib/http";
import { KIND_LABEL } from "../../answer-view";
import { Nav } from "../../nav";

export const dynamic = "force-dynamic";

const dateFmt = new Intl.DateTimeFormat("uk-UA", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Kyiv" });
const fmt = (d: string | Date | null) => (d ? dateFmt.format(new Date(d)) : "—");
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");

const FINISH: Record<string, string> = { completed: "усі питання пройдено", host: "завершено ведучим", inactive: "автоматично: 10 хв без дій ведучого" };

/** Game report for its host (server-rendered) with a streaming CSV download of every answer. */
export default async function GameReportPage({ params }: { params: Promise<{ id: string }> }) {
  const host = await requireHost();
  const id = intId((await params).id);
  const report = id ? await gameReport(host.hostId, id) : null;
  if (!report) {
    const denied = id ? (await gameAccess(host, id)) === "forbidden" : false;
    return (
      <>
        <Nav host={host} />
        <main>
          <h1>{denied ? "Немає доступу" : "Гру не знайдено"}</h1>
          <p className="muted">{denied ? "Звіт бачить лише ведучий цієї гри." : "Перевірте посилання."}</p>
          <Link href="/">До моїх вікторин</Link>
        </main>
      </>
    );
  }
  const { game, players, questions } = report;
  return (
    <>
      <Nav host={host} />
      <main className="wide">
        <header className="top">
          <div>
            <h1>Звіт: {game.title || "Без назви"}</h1>
            <p className="muted">
              Код {game.code} · створено {fmt(game.createdAt)}
              {game.finishedAt ? ` · завершено ${fmt(game.finishedAt)}` : " · гра ще триває"}
              {game.finishReason ? ` (${FINISH[game.finishReason] ?? game.finishReason})` : ""}
            </p>
          </div>
          <div className="row">
            {game.status !== "finished" ? <Link className="btn" href={`/host/${game.id}`}>Пульт</Link> : null}
            <a className="btn primary" href={`/api/games/${game.id}/csv`} download data-testid="csv-link">
              Завантажити CSV
            </a>
          </div>
        </header>

        <section className="stats">
          <div><strong>{game.players}</strong><span>учасників</span></div>
          <div><strong>{game.questionCount}</strong><span>питань</span></div>
          <div><strong>{game.answers}</strong><span>відповідей</span></div>
          <div><strong>{game.kicked}</strong><span>видалено</span></div>
        </section>

        <h2>Підсумкова таблиця</h2>
        {players.length === 0 ? <p className="muted">Ніхто не приєднався.</p> : null}
        <table className="table" data-testid="report-players">
          <thead>
            <tr><th>Місце</th><th>Учасник</th><th>Бали</th><th>Правильних</th><th>Відповідей</th></tr>
          </thead>
          <tbody>
            {players.map((p, i) => (
              <tr key={i} className={p.kicked ? "kicked" : ""}>
                <td>{p.rank ?? "—"}</td>
                <td>{p.name}{p.kicked ? " (видалений)" : ""}</td>
                <td>{p.score}</td>
                <td>{p.correct}</td>
                <td>{p.answered} / {game.questionCount}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <h2>Питання</h2>
        <table className="table" data-testid="report-questions">
          <thead>
            <tr><th>№</th><th>Питання</th><th>Тип</th><th>Відповіли</th><th>Правильно</th><th>Середній час</th><th>Середні бали</th></tr>
          </thead>
          <tbody>
            {questions.map((q) => (
              <tr key={q.idx}>
                <td>{q.idx + 1}</td>
                <td>{q.text}</td>
                <td>{KIND_LABEL[q.kind]}</td>
                <td>{q.answered}</td>
                <td>{q.correct} ({pct(q.correct, q.answered)})</td>
                <td>{q.avgElapsedMs === null ? "—" : `${(q.avgElapsedMs / 1000).toFixed(1)} с з ${q.timeLimitSec}`}</td>
                <td>{q.avgPoints ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </main>
    </>
  );
}
