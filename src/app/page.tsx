import { requireHost } from "@/lib/auth";

export const dynamic = "force-dynamic";

/** "My quizzes". The list and the editor arrive in Task 2; for now the page proves the session works. */
export default async function HomePage() {
  const host = await requireHost();
  return (
    <main>
      <header className="top">
        <div>
          <h1>Мої вікторини</h1>
          <p className="muted">Ведучий: {host.name}</p>
        </div>
        <form method="post" action="/api/auth/logout">
          <button className="btn" type="submit">Вийти</button>
        </form>
      </header>
    </main>
  );
}
