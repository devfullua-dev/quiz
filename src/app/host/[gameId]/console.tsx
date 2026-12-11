"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { HostGameView, HostStep } from "@/lib/domain/host";
import { AnswerText, KIND_LABEL } from "../../answer-view";
import { coalesce, useLive } from "../../live";

const STEP_LABEL: Record<HostStep, string> = {
  start: "Почати гру",
  pause: "Пауза",
  resume: "Продовжити",
  close: "Завершити питання",
  next: "Наступне питання",
  finish: "Завершити гру",
};

/** One id per open console tab: the server lets only the lease holder run steps. */
function consoleId(gameId: number): string {
  const key = `quiz-console-${gameId}`;
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID().replace(/-/g, "");
    sessionStorage.setItem(key, id);
  }
  return id;
}

/**
 * Host console. Polls the server state (also the heartbeat of the controller lease); the countdown
 * is drawn from the server's remainingMs on the local monotonic clock. Buttons are exactly the
 * steps the server allows in the current phase; the server checks again anyway.
 * Task 5 replaces polling with server-sent events.
 */
export function HostConsole({ initial }: { initial: HostGameView }) {
  const [view, setView] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState(0);
  const [deadline, setDeadline] = useState<number | null>(null);
  const [cid, setCid] = useState<string | null>(null);

  const apply = useCallback((v: HostGameView) => {
    setDeadline(v.remainingMs === null ? null : performance.now() + v.remainingMs);
    setNow(performance.now());
    setView(v);
  }, []);

  const load = useCallback(async () => {
    if (!cid) return;
    try {
      const res = await fetch(`/api/host/games/${initial.id}`, { cache: "no-store", headers: { "x-controller-id": cid } });
      if (res.ok) apply((await res.json()) as HostGameView);
    } catch {
      /* offline: keep the last view, retry on the next tick */
    }
  }, [initial.id, apply, cid]);

  useEffect(() => {
    const t = setTimeout(() => setCid(consoleId(initial.id)), 0);
    return () => clearTimeout(t);
  }, [initial.id]);

  const live = useLive(cid ? `/api/host/games/${initial.id}/events` : null, null, load);

  useEffect(() => {
    if (!cid) return;
    const reload = coalesce(load);
    const first = setTimeout(reload, 0);
    // also the controller-lease heartbeat: never slower than every 5 s
    const poll = setInterval(reload, Math.min(live.pollMs, 4000));
    const tick = setInterval(() => setNow(performance.now()), 200);
    return () => {
      clearTimeout(first);
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load, cid, live.pollMs]);

  async function post(path: string, body?: unknown, confirmText?: string) {
    if (!cid) return;
    if (confirmText && !confirm(confirmText)) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/host/games/${view.id}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-controller-id": cid },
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

  const remainingMs = deadline === null || now === 0 ? view.remainingMs : Math.max(0, deadline - now);
  const remaining = remainingMs === null ? null : Math.ceil(remainingMs / 1000);
  const active = view.players.filter((p) => !p.kicked);
  const q = view.question;
  const control = view.controller === "you";
  const isLast = view.currentIdx + 1 >= view.questionCount;
  const autoSoon = view.autoFinishInMs !== null && view.autoFinishInMs < 120_000;

  return (
    <div className="host">
      <header className="top">
        <div>
          <h1>{view.title || "Без назви"}</h1>
          <p className="muted" data-testid="phase">
            {phaseLabel(view.phase)}
            {view.currentIdx >= 0 ? ` · питання ${view.currentIdx + 1} з ${view.questionCount}` : ` · ${view.questionCount} питань`}
            {view.phase === "finished" && view.finishReason ? ` · ${finishLabel(view.finishReason)}` : ""}
          </p>
          <p className="row small">
            <a href={`/screen/${view.code}`} target="_blank" rel="noreferrer">Великий екран ↗</a>
            {view.phase === "finished" ? <Link href={`/games/${view.id}`}>Звіт про гру</Link> : null}
          </p>
        </div>
        <div className="code-box" aria-label="Код гри">
          <span className={`live-dot ${live.connected ? (live.bus === "redis" ? "on" : "degraded") : "off"}`} title={liveTitle(live.connected, live.bus)} />
          <span className="muted small">Код для входу на /play</span>
          <strong data-testid="game-code">{view.code}</strong>
        </div>
      </header>

      {view.phase !== "finished" && !live.connected ? (
        <p className="status status-offline" role="status" data-testid="live-status">З&apos;єднання з сервером відновлюється… Пульт оновлюється щосекунди.</p>
      ) : view.phase !== "finished" && live.bus === "local" ? (
        <p className="status status-offline" role="status" data-testid="live-status">
          Redis недоступний: живі оновлення замінено опитуванням щосекунди. Гра, таймери й відповіді працюють; учасники бачать
          попередження. Після повернення Redis усе відновиться саме.
        </p>
      ) : null}

      {view.controller === "other" && view.phase !== "finished" ? (
        <div className="conflict" role="status">
          <p>Пультом зараз керує інший пристрій або вкладка. Тут — лише перегляд.</p>
          <button className="btn" disabled={busy} onClick={() => post("control")}>Керувати звідси</button>
        </div>
      ) : null}
      {autoSoon && control ? (
        <p className="warn" role="status">
          Без ваших дій гра завершиться автоматично через {Math.ceil((view.autoFinishInMs ?? 0) / 1000)} с.
        </p>
      ) : null}
      {message ? <p className="error" role="alert">{message}</p> : null}

      {view.phase !== "finished" ? (
        <div className="row controls">
          {view.allowed.map((step) => (
            <button
              key={step}
              className={`btn${step === "finish" ? " danger" : " primary"}`}
              disabled={busy || !control || (step === "start" && active.length === 0)}
              onClick={() =>
                post("step", { step }, step === "finish" ? "Завершити гру для всіх учасників?" : undefined)
              }
            >
              {step === "next" && isLast ? "Показати підсумки" : STEP_LABEL[step]}
            </button>
          ))}
          <button className="btn" disabled={busy || !control} onClick={() => post("join", { open: !view.joinOpen })}>
            {view.joinOpen ? "Закрити вхід" : "Відкрити вхід"}
          </button>
          <span className="muted">Учасників: {active.length}</span>
        </div>
      ) : null}

      {q && view.phase !== "lobby" ? (
        <section className="card host-question">
          <div className="q-head">
            <span className="tag">{KIND_LABEL[q.kind]}</span>
            <span className="spacer" />
            {view.phase === "question" && remaining !== null ? <strong className="timer">{remaining} с</strong> : null}
            {view.phase === "paused" && view.pausedRemainingMs !== null ? <strong className="timer">⏸ {Math.ceil(view.pausedRemainingMs / 1000)} с</strong> : null}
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
                  disabled={busy || !control}
                  onClick={() => post(`players/${p.id}/kick`, {}, `Видалити «${p.name}» з гри? Повернутися з цього пристрою не вийде.`)}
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

function liveTitle(connected: boolean, bus: string | null): string {
  if (!connected) return "Живе з'єднання відновлюється — оновлення щосекунди";
  return bus === "redis" ? "Живі оновлення" : "Redis недоступний — оновлення щосекунди";
}

function phaseLabel(p: HostGameView["phase"]): string {
  return { lobby: "Лобі", question: "Питання триває", closing: "Час вийшов", reveal: "Відповіді показано", paused: "Пауза", finished: "Гру завершено" }[p];
}

function finishLabel(r: string): string {
  return r === "completed" ? "усі питання пройдено" : r === "inactive" ? "автоматично: 10 хв без дій ведучого" : r === "host" ? "завершено ведучим" : r;
}
