import type { Metadata, Viewport } from "next";
import { PlayApp } from "./play-app";

export const metadata: Metadata = { title: "Гра — Вікторина" };
export const viewport: Viewport = { width: "device-width", initialScale: 1 };

/** Participant's phone. No registration: game code + name. */
export default async function PlayPage({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const code = (await searchParams).code ?? "";
  return (
    <main className="play">
      <PlayApp initialCode={/^\d{6}$/.test(code) ? code : ""} />
    </main>
  );
}
