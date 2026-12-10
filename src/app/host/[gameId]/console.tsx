"use client";

import { useCallback, useEffect, useState } from "react";
import type { HostGameView } from "@/lib/domain/host";
import { AnswerText, KIND_LABEL } from "../../answer-view";

const POLL_MS = 1000;

/**
 * Host console (lobby + basic steps). Polls the server state; the countdown is drawn from the
 * server's remainingMs against the local monotonic clock. Task 4 adds pause/skip/end and the
 * controller lease; Task 5 replaces polling with server-sent events.
 */
export function HostConsole({ initial }: { initial: HostGameView }) {
  const [view, setView] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const [deadline, setDeadline] = useState<number | null>(null);

  const apply = useCallback((v: HostGameView) => {
    setDeadline(v.remainingMs === null ? null : performance.now() + v.remainingMs);
    setNow(performance.now());
    setView(v);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/host/games/${initial.id}`, { cache: "no-store" });
      if (res.ok) apply((await res.json()) as HostGameView);
    } catch {
      /* offline: keep the last view, retry on the next tick */
    }
  }, [initial.id, apply]);

  useEffect(() => {
    const poll = setInterval(load, POLL_MS);
    const tick = setInterval(() => setNow(performance.now()), 200);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load]);

  async function step(path: string, body?: unknown) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/host/games/${view.id}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) setMessage(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Не вдалося");
      await load();
    } catch {
      setMessage("Немає з'єднання з сервером");
    } finally {
      setBusy(false);
    }
  }

  // Before the first poll the server's own remainingMs is shown; afterwards the local monotonic clock.
  const remainingMs = deadline === null || now === 0 ? view.remainingMs : Math.max(0, deadline - now);
  const remaining = remainingMs === null ? null : Math.ceil(remainingMs / 1000);
  const active = view.players.filter((p) => !p.kicked);
  const q = view.question;

  return (
    <div className="host">
      <header className="top">
        <div>
          <h1>{view.title || "Без назви"}</h1>
          <p className="muted">
            {phaseLabel(view.phase)}
            {view.currentIdx >= 0 ? ` · питання ${view.currentIdx + 1} з ${view.questionCount}` : ` · ${view.questionCount} питань`}
          </p>
        </div>
        <div className="code-box" aria-label="Код гри">
          <span className="muted small">Код для входу на /play</span>
          <strong data-testid="game-code">{view.code}</strong>
        </div>
      </header>

      {message ? <p className="error" role="alert">{message}</p> : null}

      <div className="row controls">
        {view.phase === "lobby" ? (
          <button className="btn primary" disabled={busy || active.length === 0} onClick={() => step("start")}>
            Почати гру
          </button>
        ) : null}
        {view.phase === "reveal" ? (
          <button className="btn primary" disabled={busy} onClick={() => step("next")}>
            {view.currentIdx + 1 >= view.questionCount ? "Завершити гру" : "Наступне питання"}
          </button>
        ) : null}
        {view.phase !== "finished" ? (
          <button className="btn" disabled={busy} onClick={() => step("join", { open: !view.joinOpen })}>
            {view.joinOpen ? "Закрити вхід" : "Відкрити вхід"}
          </button>
        ) : null}
        <span className="muted">Учасників: {active.length}</span>
      </div>

      {q && view.phase !== "lobby" ? (
        <section className="card host-question">
          <div className="q-head">
            <span className="tag">{KIND_LABEL[q.kind]}</span>
            <span className="spacer" />
            {view.phase === "question" && remaining !== null ? <strong className="timer">{remaining} с</strong> : null}
            {view.phase === "closing" ? <span className="muted">Час вийшов, приймаємо відповіді в дорозі…</span> : null}
          </div>
          <h2>{q.text}</h2>
          {q.options.length > 0 ? (
            <ol className="preview">
              {q.options.map((o, i) => (
                <li key={i}>{o}</li>
              ))}
            </ol>
          ) : null}
          <p>
            Відповіли: <strong data-testid="answered">{view.answered}</strong> з {view.activePlayers}
          </p>
          {view.correctAnswer ? (
            <p>
              Правильна відповідь: <strong><AnswerText answer={view.correctAnswer} options={q.options} kind={q.kind} /></strong>
            </p>
          ) : null}
        </section>
      ) : null}

      <section>
        <h2>{view.phase === "lobby" ? "Учасники в лобі" : "Таблиця"}</h2>
        {view.players.length === 0 ? <p className="muted">Поки нікого. Учасники входять на /play за кодом {view.code}.</p> : null}
        <ol className="players">
          {view.players.map((p) => (
            <li key={p.id} className={p.kicked ? "kicked" : ""}>
              <span className="grow">{p.name}</span>
              {view.phase === "question" || view.phase === "closing" ? <span className="small muted">{p.answered ? "✓ відповів" : "…"}</span> : null}
              <span className="score">{p.score}</span>
              {p.kicked ? (
                <span className="small muted">видалено</span>
              ) : view.phase !== "finished" ? (
                <button
                  className="btn small danger"
                  disabled={busy}
                  onClick={() => {
                    if (confirm(`Видалити «${p.name}» з гри? Повернутися з цього пристрою не вийде.`)) void step(`players/${p.id}/kick`);
                  }}
                >
                  Видалити
                </button>
              ) : null}
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function phaseLabel(p: HostGameView["phase"]): string {
  return { lobby: "Лобі", question: "Питання триває", closing: "Час вийшов", reveal: "Відповіді показано", paused: "Пауза", finished: "Гру завершено" }[p];
}
