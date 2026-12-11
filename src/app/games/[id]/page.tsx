import Link from "next/link";
import { requireHost } from "@/lib/auth";
import { gameAccess } from "@/lib/domain/access";
import type { AnswerPayload, QuestionKind } from "@/lib/domain/questions";
import { DISTRIBUTION_TOP, gameReport, type DistributionRow, type ReportAnswer, type ReportQuestion } from "@/lib/domain/report";
import { intId } from "@/lib/http";
import { AnswerText, KIND_LABEL } from "../../answer-view";
import { Nav } from "../../nav";

export const dynamic = "force-dynamic";

const dateFmt = new Intl.DateTimeFormat("uk-UA", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Kyiv" });
const fmt = (d: string | Date | null) => (d ? dateFmt.format(new Date(d)) : "—");
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");

const FINISH: Record<string, string> = { completed: "усі питання пройдено", host: "завершено ведучим", inactive: "автоматично: 10 хв без дій ведучого" };

/** Game report for its host (server-rendered) with a streaming CSV download of every answer. */
export default async function GameReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string }> }) {
  const host = await requireHost();
  const [{ id: rawId }, sp] = await Promise.all([params, searchParams]);
  const id = intId(rawId);
  const pageNo = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const report = id ? await gameReport(host.hostId, id, pageNo - 1) : null;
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
  const { game, players, questions, answers, page } = report;
  const cell = new Map<string, ReportAnswer>(answers.map((a) => [`${a.playerId}:${a.idx}`, a]));
  const pagePlayers = players.slice(page.index * page.size, (page.index + 1) * page.size);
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

        <h2>Розподіл відповідей</h2>
        {questions.map((q) => (
          <section key={q.idx} className="card report-q" data-testid={`report-distribution-${q.idx}`}>
            <h3>
              {q.idx + 1}. {q.text} <span className="tag">{KIND_LABEL[q.kind]}</span>
            </h3>
            {q.correctAnswer === null || q.distribution === null ? (
              <p className="muted">Питання ще не завершене — розподіл і правильну відповідь буде видно після нього.</p>
            ) : (
              <>
                <p className="small">
                  Правильна відповідь: <strong><AnswerText answer={q.correctAnswer} options={q.options} kind={q.kind} /></strong> · відповіли {q.answered}
                </p>
                <Distribution q={q} rows={q.distribution} />
              </>
            )}
          </section>
        ))}

        <h2>Відповіді учасників</h2>
        <p className="muted small">Відповідь · час від появи питання (сервер) · бали. Усі відповіді одним файлом — у CSV.</p>
        <div className="table-scroll">
          <table className="table matrix" data-testid="report-matrix">
            <thead>
              <tr>
                <th>Учасник</th>
                {questions.map((q) => (
                  <th key={q.idx} title={q.text}>{q.idx + 1}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pagePlayers.map((p) => (
                <tr key={p.id} className={p.kicked ? "kicked" : ""}>
                  <td>{p.name}</td>
                  {questions.map((q) => {
                    const a = cell.get(`${p.id}:${q.idx}`);
                    if (!a) return <td key={q.idx} className="muted">—</td>;
                    return (
                      <td key={q.idx} className={a.correct ? "ok" : "bad"}>
                        <div>{payloadText(a.payload, q.options, q.kind)}</div>
                        <div className="small muted">{(a.elapsedMs / 1000).toFixed(1)} с · {a.points}</div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {page.pages > 1 ? (
          <nav className="row pager" aria-label="Сторінки учасників">
            {Array.from({ length: page.pages }, (_, i) =>
              i === page.index ? (
                <strong key={i}>{i + 1}</strong>
              ) : (
                <Link key={i} href={`/games/${game.id}?page=${i + 1}`}>{i + 1}</Link>
              ),
            )}
          </nav>
        ) : null}
      </main>
    </>
  );
}

function payloadText(payload: AnswerPayload, options: string[], kind: QuestionKind): string {
  if (payload.kind === "number") return String(payload.value);
  return payload.indexes.map((i) => options[i] ?? "?").join(kind === "order" ? " → " : ", ");
}

/** Bars per option (single/multi) or per distinct answer (number/order, most frequent first). */
function Distribution({ q, rows }: { q: ReportQuestion; rows: DistributionRow[] }) {
  const shown = q.kind === "single" || q.kind === "multi" ? rows : rows.slice(0, DISTRIBUTION_TOP);
  const rest = rows.slice(shown.length).reduce((n, r) => n + r.count, 0);
  const max = Math.max(1, ...rows.map((r) => r.count));
  if (q.answered === 0) return <p className="muted">Ніхто не відповів.</p>;
  return (
    <ul className="dist">
      {shown.map((r, i) => (
        <li key={i} className={r.correct ? "ok" : ""}>
          <span className="dist-label">
            {r.answer.kind === "option" ? q.options[r.answer.index] ?? "?" : payloadText(r.answer.payload, q.options, q.kind)}
            {r.correct ? " ✓" : ""}
          </span>
          <span className="dist-bar" style={{ width: `${Math.round((r.count / max) * 100)}%` }} />
          <span className="dist-count">{r.count}</span>
        </li>
      ))}
      {rest > 0 ? <li className="muted">інші відповіді: {rest}</li> : null}
    </ul>
  );
}
