import { randomUUID } from "node:crypto";
import Link from "next/link";
import { currentHost } from "@/lib/auth";
import { listPublicTopics, searchPublicQuizzes } from "@/lib/domain/quizzes";
import { Nav } from "../nav";

export const dynamic = "force-dynamic";

const KIND_LABEL = { single: "один варіант", multi: "кілька варіантів", number: "число", order: "порядок" } as const;

function str(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/**
 * Public library. Fully server-rendered (no client components, no spinners): the search state
 * lives in the URL (?q=&topic=), so results are in the first HTML and links are shareable.
 * Only whitelisted fields reach the page — answer keys never leave the server here.
 */
export default async function ExplorePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const q = str(sp.q);
  const topic = str(sp.topic);
  const [host, cards, topics] = await Promise.all([currentHost(), searchPublicQuizzes(q, topic), listPublicTopics()]);
  const topicHref = (t: string) => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (t) p.set("topic", t);
    const s = p.toString();
    return s ? `/explore?${s}` : "/explore";
  };
  return (
    <>
      <Nav host={host} />
      <main>
        <h1>Публічні вікторини</h1>
        <form method="get" action="/explore" className="search" role="search">
          <input type="search" name="q" defaultValue={q} placeholder="Пошук за назвою або темою" aria-label="Пошук" />
          {topic ? <input type="hidden" name="topic" value={topic} /> : null}
          <button className="btn" type="submit">Знайти</button>
        </form>
        <div className="chips" aria-label="Теми">
          <Link href={topicHref("")} className={topic ? "chip" : "chip active"}>Усі теми</Link>
          {topics.map((t) => (
            <Link key={t} href={topicHref(t)} className={t === topic ? "chip active" : "chip"}>{t}</Link>
          ))}
        </div>
        <p className="muted" data-testid="result-count">Знайдено: {cards.length}</p>
        {cards.length === 0 ? <p>Нічого не знайдено. Спробуйте інший запит або тему.</p> : null}
        <ul className="cards">
          {cards.map((c) => (
            <li key={c.id} className="card" data-quiz-id={c.id}>
              <div className="card-head">
                <h2>{c.title}</h2>
                <span className="tag">{c.topic || "Без теми"}</span>
              </div>
              <p className="muted">{c.questionCount} питань</p>
              <ol className="preview">
                {c.preview.map((p, i) => (
                  <li key={i}>
                    <span>{p.text}</span> <span className="muted">· {KIND_LABEL[p.kind]}</span>
                    {p.options.length > 0 ? <div className="muted small">{p.options.join(" / ")}</div> : null}
                  </li>
                ))}
              </ol>
              {host ? (
                <form method="post" action={`/api/quizzes/${c.id}/copy`}>
                  <input type="hidden" name="key" value={randomUUID()} />
                  <button className="btn primary" type="submit">Скопіювати до моїх</button>
                </form>
              ) : (
                <p className="small"><Link href="/login">Увійдіть як ведучий</Link>, щоб скопіювати.</p>
              )}
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}
