import type { Metadata } from "next";
import { screenState } from "@/lib/domain/screen";
import { serverNow } from "@/lib/http";
import { BigScreen } from "./big-screen";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Великий екран — Вікторина" };

export default async function ScreenPage({ params }: { params: Promise<{ code: string }> }) {
  const code = (await params).code;
  const view = await screenState(code, serverNow());
  if (!view) {
    return (
      <main className="screen center">
        <h1>Гру з кодом {code.slice(0, 6)} не знайдено</h1>
      </main>
    );
  }
  return <BigScreen initial={view} />;
}
