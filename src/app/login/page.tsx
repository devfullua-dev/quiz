import { listHosts } from "@/lib/domain/hosts";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const [hosts, sp] = await Promise.all([listHosts(), searchParams]);
  return (
    <main>
      <h1>Вхід ведучого</h1>
      <p className="muted">Оберіть обліковий запис зі списку. Учасники входять без реєстрації — за кодом гри та ім&apos;ям.</p>
      {sp.error ? <p className="error">Не вдалося увійти: оберіть ведучого зі списку.</p> : null}
      <form method="post" action="/api/auth/login">
        <ul className="hosts">
          {hosts.map((h) => (
            <li key={h.id}>
              <button className="host-btn" type="submit" name="hostId" value={h.id}>
                {h.name}
              </button>
            </li>
          ))}
        </ul>
      </form>
    </main>
  );
}
