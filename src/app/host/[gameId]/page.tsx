import Link from "next/link";
import { requireHost } from "@/lib/auth";
import { gameAccess } from "@/lib/domain/access";
import { hostGameState } from "@/lib/domain/host";
import { intId, serverNow } from "@/lib/http";
import { Nav } from "../../nav";
import { HostConsole } from "./console";

export const dynamic = "force-dynamic";

export default async function HostGamePage({ params }: { params: Promise<{ gameId: string }> }) {
  const host = await requireHost();
  const id = intId((await params).gameId);
  const view = id ? await hostGameState(host, id, serverNow()) : null;
  if (!view) {
    const denied = id ? (await gameAccess(host, id)) === "forbidden" : false;
    return (
      <>
        <Nav host={host} />
        <main>
          <h1>{denied ? "Немає доступу" : "Гру не знайдено"}</h1>
          <p className="muted">{denied ? "Цю гру проводить інший ведучий." : "Перевірте посилання."}</p>
          <Link href="/">До моїх вікторин</Link>
        </main>
      </>
    );
  }
  return (
    <>
      <Nav host={host} />
      <main className="wide">
        <HostConsole initial={view} />
      </main>
    </>
  );
}
