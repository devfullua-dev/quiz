import Link from "next/link";
import type { HostSession } from "@/lib/session";

/** Top navigation (server component, no client JS). */
export function Nav({ host }: { host: HostSession | null }) {
  return (
    <nav className="nav">
      <Link href="/" className="brand">Вікторина</Link>
      <Link href="/">Мої вікторини</Link>
      <Link href="/explore">Публічні</Link>
      <span className="spacer" />
      {host ? (
        <form method="post" action="/api/auth/logout" className="nav-user">
          <span>{host.name}</span>
          <button className="btn small" type="submit">Вийти</button>
        </form>
      ) : (
        <Link href="/login">Увійти</Link>
      )}
    </nav>
  );
}
