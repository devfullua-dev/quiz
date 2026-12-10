"use client";

import { useCallback, useEffect, useState } from "react";
import type { ScreenView } from "@/lib/domain/screen";
import { AnswerText, KIND_LABEL } from "../../answer-view";
import { coalesce, useLive } from "../../live";

/** Projector view: code and lobby, the running question with a timer, results and the top 10. */
export function BigScreen({ initial }: { initial: ScreenView }) {
  const [view, setView] = useState(initial);
  const [now, setNow] = useState(0);
  const [deadline, setDeadline] = useState<number | null>(null);
  const [origin, setOrigin] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/screen/${initial.code}`, { cache: "no-store" });
      if (!res.ok) return;
      const v = (await res.json()) as ScreenView;
      setDeadline(v.remainingMs === null ? null : performance.now() + v.remainingMs);
      setNow(performance.now());
      setView(v);
    } catch {
      /* keep showing the last state */
    }
  }, [initial.code]);

  const live = useLive(`/api/screen/${initial.code}/events`, null, load);

  useEffect(() => {
    const reload = coalesce(load);
    const first = setTimeout(() => {
      setOrigin(window.location.origin);
      void reload();
    }, 0);
    const poll = setInterval(reload, live.pollMs);
    const tick = setInterval(() => setNow(performance.now()), 200);
    return () => {
      clearTimeout(first);
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [load, live.pollMs]);

  const remainingMs = deadline === null || now === 0 ? view.remainingMs : Math.max(0, deadline - now);
  const q = view.question;
  const maxVotes = Math.max(1, ...(view.reveal?.distribution ?? [0]));

  return (
    <main className="screen">
      <header className="screen-top">
        <span className="screen-title">{view.title}</span>
        <span className="screen-code">
          {origin ? `${origin.replace(/^https?:\/\//, "")}/play` : "/play"} · код <strong data-testid="screen-code">{view.code}</strong>
        </span>
      </header>

      {view.phase === "lobby" && view.lobby ? (
        <section className="center">
          <p className="screen-hint">Заходьте на <strong>{origin ? `${origin}/play` : "/play"}</strong> і введіть код</p>
          <p className="screen-big-code">{view.code}</p>
          <p className="screen-count" data-testid="lobby-count">Учасників: {view.lobby.total}</p>
          <ul className="screen-names">
            {view.lobby.names.map((n, i) => (
              <li key={`${n}-${i}`}>{n}</li>
            ))}
            {view.lobby.total > view.lobby.names.length ? <li className="muted">і ще {view.lobby.total - view.lobby.names.length}</li> : null}
          </ul>
        </section>
      ) : null}

      {q && (view.phase === "question" || view.phase === "closing" || view.phase === "paused" || view.phase === "reveal") ? (
        <section>
          <div className="screen-qhead">
            <span className="tag">{KIND_LABEL[q.kind]}</span>
            <span>
              Питання {q.idx + 1} з {view.questionCount}
            </span>
            <span className="spacer" />
            {view.phase === "question" && remainingMs !== null ? <span className="screen-timer" data-testid="screen-timer">{Math.ceil(remainingMs / 1000)}</span> : null}
            {view.phase === "paused" ? <span className="screen-timer">⏸ Пауза</span> : null}
            {view.phase === "closing" ? <span className="screen-timer">0</span> : null}
          </div>
          <h1 className="screen-question">{q.text}</h1>
          {/* eslint-disable-next-line @next/next/no-img-element -- own /api/images, ≤ 2 MB */}
          {q.imageUrl ? <img className="screen-image" src={q.imageUrl} alt="" /> : null}
          {q.options.length > 0 ? (
            <ol className="screen-options">
              {q.options.map((o, i) => {
                const isCorrect = view.reveal?.correctAnswer.kind === "choice" && q.kind !== "order" && view.reveal.correctAnswer.indexes.includes(i);
                const votes = view.reveal?.distribution?.[i];
                return (
                  <li key={i} className={isCorrect ? "correct" : view.reveal && q.kind !== "order" ? "dim" : ""}>
                    <span className="grow">{o}</span>
                    {votes !== undefined ? (
                      <span className="votes">
                        <span className="bar" style={{ width: `${(votes / maxVotes) * 100}%` }} />
                        {votes}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          ) : null}
          {view.phase !== "reveal" ? (
            <p className="screen-count">
              Відповіли: <strong data-testid="screen-answered">{view.answered}</strong> з {view.activePlayers}
            </p>
          ) : null}
          {view.reveal ? (
            <p className="screen-answer" data-testid="screen-answer">
              Правильна відповідь: <strong><AnswerText answer={view.reveal.correctAnswer} options={q.options} kind={q.kind} /></strong> · правильно {view.reveal.correct} з{" "}
              {view.reveal.answered}
            </p>
          ) : null}
        </section>
      ) : null}

      {view.leaderboard && (view.phase === "reveal" || view.phase === "finished") ? (
        <section className="screen-board">
          <h2>{view.phase === "finished" ? "Підсумки" : "Таблиця лідерів"}</h2>
          {view.leaderboard.length === 0 ? <p className="muted">Учасників немає</p> : null}
          <ol className="leaders" data-testid="leaderboard">
            {view.leaderboard.map((r, i) => (
              <li key={i} className={r.rank <= 3 && view.phase === "finished" ? `top top${r.rank}` : ""}>
                <span className="place">{r.rank}</span>
                <span className="grow">{r.name}</span>
                <span className="score">{r.score}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </main>
  );
}
