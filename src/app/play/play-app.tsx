"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AnswerResult, PlayerView, PublicQuestion, PushedQuestion } from "@/sim/contract";
import type { AnswerPayload } from "@/lib/domain/questions";
import { AnswerText, KIND_LABEL } from "../answer-view";
import { coalesce, useLive } from "../live";

/**
 * Phone page. Kept in localStorage: a random device id (the same phone returns as the same
 * participant and a removed one cannot come back) and the participant token. A pending answer is
 * stored too, so a reload or lost network retries it with the SAME requestId (never twice).
 * The countdown is drawn from the server's remainingMs on the monotonic clock (performance.now);
 * the phone's wall clock is only sent as clientTs for diagnostics.
 */
const DEVICE_KEY = "quiz-device";
const SESSION_KEY = "quiz-play";
const PENDING_KEY = "quiz-play-pending";
const RETRY_MS = 1500;

interface Session {
  token: string;
  code: string;
  name: string;
}
interface Pending {
  token: string;
  idx: number;
  requestId: string;
  payload: AnswerPayload;
  clientElapsedMs: number;
}

function readJsonKey<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function deviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = crypto.randomUUID().replace(/-/g, "");
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

export function PlayApp({ initialCode }: { initialCode: string }) {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<PlayerView | null>(null);
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastCode, setLastCode] = useState(initialCode);
  const [lastName, setLastName] = useState("");

  useEffect(() => {
    const s = readJsonKey<Session>(SESSION_KEY);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage exists only after mount
    if (s && (!initialCode || s.code === initialCode)) setSession(s);
    if (s) setLastName(s.name);
    setReady(true);
  }, [initialCode]);

  // The newest view applied; a read that left before a pushed question must not undo it.
  const current = useRef<PlayerView | null>(null);
  const show = useCallback((v: PlayerView | null) => {
    current.current = v;
    setView(v);
  }, []);

  const leave = useCallback((msg: string | null, keepCode: string) => {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(PENDING_KEY);
    setSession(null);
    show(null);
    setNotice(msg);
    setLastCode(keepCode);
  }, [show]);

  const shownAt = useRef<{ idx: number; at: number } | null>(null);
  const [deadline, setDeadline] = useState<number | null>(null);

  const load = useCallback(async () => {
    if (!session) return;
    try {
      const res = await fetch("/api/play/state", { headers: { authorization: `Bearer ${session.token}` }, cache: "no-store" });
      setOffline(false);
      if (res.status === 401) {
        // Another tab of this phone may have joined again and replaced the token.
        const fresh = readJsonKey<Session>(SESSION_KEY);
        if (fresh && fresh.token !== session.token) setSession(fresh);
        else leave("Сесію не знайдено — увійдіть знову.", session.code);
        return;
      }
      if (!res.ok) return;
      const v = (await res.json()) as PlayerView;
      if (current.current && v.version < current.current.version) return; // older than what is shown
      if (v.phase === "kicked") {
        leave("Ведучий видалив вас із цієї гри.", "");
        return;
      }
      if (v.question && v.phase === "question" && shownAt.current?.idx !== v.question.idx) {
        // The server records its own "shown" time at this same delivery; the phone measures from here.
        shownAt.current = { idx: v.question.idx, at: performance.now() };
      }
      setDeadline(v.remainingMs === null ? null : performance.now() + v.remainingMs);
      show(v);
    } catch {
      setOffline(true);
    }
  }, [session, leave, show]);

  // A new question pushed in the live stream: shown at once, without a request.
  const onEvent = useCallback(
    (event: string, data: unknown) => {
      const prev = current.current;
      if (event !== "question" || !prev) return;
      const p = data as PushedQuestion;
      if (p.version <= prev.version || prev.phase === "kicked") return;
      shownAt.current = { idx: p.question.idx, at: performance.now() };
      setDeadline(performance.now() + p.remainingMs);
      show({ ...prev, version: p.version, questionCount: p.questionCount, joinOpen: p.joinOpen, phase: "question", question: p.question, remainingMs: p.remainingMs, answered: false, result: null });
    },
    [show],
  );

  // Live signals (SSE) make the phone switch at once; polling is the safety net.
  const live = useLive(session ? "/api/play/events" : null, session ? { authorization: `Bearer ${session.token}` } : null, load, onEvent);

  useEffect(() => {
    if (!session) return;
    const reload = coalesce(load);
    const first = setTimeout(reload, 0);
    const t = setInterval(reload, live.pollMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(first);
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [session, load, live.pollMs]);

  if (!ready) return <p className="muted">Завантаження…</p>;
  if (!session) {
    return (
      <JoinForm
        code={lastCode}
        name={lastName}
        notice={notice}
        onJoined={(s) => {
          localStorage.setItem(SESSION_KEY, JSON.stringify(s));
          setNotice(null);
          setSession(s);
        }}
      />
    );
  }
  return (
    <Game
      session={session}
      view={view}
      offline={offline}
      degraded={live.bus === "local"}
      shownAt={shownAt}
      deadline={deadline}
      reload={load}
      onLeave={() => leave(null, session.code)}
    />
  );
}

// ------------------------------------------------------------------ join

function JoinForm({ code: code0, name: name0, notice, onJoined }: { code: string; name: string; notice: string | null; onJoined: (s: Session) => void }) {
  const [code, setCode] = useState(code0);
  const [name, setName] = useState(name0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/play/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: code.trim(), name, deviceId: deviceId() }),
      });
      const body = (await res.json()) as { token?: string; name?: string; message?: string };
      if (res.ok && body.token) onJoined({ token: body.token, code: code.trim(), name: body.name ?? name });
      else setError(body.message ?? "Не вдалося увійти");
    } catch {
      setError("Немає з'єднання. Спробуйте ще раз.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="join card" onSubmit={submit}>
      <h1>Вхід у гру</h1>
      {notice ? <p className="warn" role="status">{notice}</p> : null}
      <label className="field">
        <span>Код гри</span>
        <input inputMode="numeric" autoComplete="off" pattern="\d{6}" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} required />
      </label>
      <label className="field">
        <span>Ваше ім&apos;я</span>
        <input maxLength={32} value={name} onChange={(e) => setName(e.target.value)} required autoComplete="nickname" />
      </label>
      {error ? <p className="error" role="alert">{error}</p> : null}
      <button className="btn primary big" disabled={busy || code.length !== 6 || !name.trim()}>
        {busy ? "Входимо…" : "Увійти"}
      </button>
    </form>
  );
}

// ------------------------------------------------------------------ game

interface GameProps {
  session: Session;
  view: PlayerView | null;
  offline: boolean;
  /** The server reports Redis unavailable: live signals fall back to polling every second. */
  degraded: boolean;
  shownAt: React.RefObject<{ idx: number; at: number } | null>;
  deadline: number | null;
  reload: () => Promise<void>;
  onLeave: () => void;
}

function Game({ session, view, offline, degraded, shownAt, deadline, reload, onLeave }: GameProps) {
  const [now, setNow] = useState(0);
  const [sending, setSending] = useState<Pending | null>(null);
  const [answerNote, setAnswerNote] = useState<string | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(performance.now()), 200);
    return () => clearInterval(t);
  }, []);

  const send = useCallback(
    async (p: Pending): Promise<void> => {
      setSending(p);
      localStorage.setItem(PENDING_KEY, JSON.stringify(p));
      for (;;) {
        try {
          const res = await fetch("/api/play/answer", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${p.token}` },
            body: JSON.stringify({ idx: p.idx, payload: p.payload, requestId: p.requestId, clientTs: Date.now(), clientElapsedMs: p.clientElapsedMs }),
          });
          if (res.status >= 500) throw new Error("server");
          const r = res.status === 401 ? null : ((await res.json()) as AnswerResult);
          if (r?.status === "rejected" && r.reason === "paused") {
            // Tapped before the host paused: keep it and send again once the game resumes.
            await new Promise((ok) => setTimeout(ok, RETRY_MS));
            continue;
          }
          localStorage.removeItem(PENDING_KEY);
          setSending(null);
          if (r?.status === "rejected") setAnswerNote(r.reason === "too_late" ? "Відповідь надійшла запізно — не зараховано." : "Відповідь не прийнято.");
          await reload();
          return;
        } catch {
          // Lost network or instance: retry the same request (same requestId => never counted twice).
          await new Promise((r) => setTimeout(r, RETRY_MS));
        }
      }
    },
    [reload],
  );

  // Resend an answer that was pending when the page was closed or the network dropped.
  useEffect(() => {
    const p = readJsonKey<Pending>(PENDING_KEY);
    if (!p || p.token !== session.token) return;
    const t = setTimeout(() => void send(p), 0);
    return () => clearTimeout(t);
  }, [session.token, send]);

  const q = view?.question ?? null;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a new question clears the previous note
    setAnswerNote(null);
  }, [q?.idx]);

  if (!view) return <p className="muted">{offline ? "Немає з'єднання, пробуємо знову…" : "Підключення…"}</p>;
  const remaining = deadline === null || now === 0 ? view.remainingMs : Math.max(0, deadline - now);

  return (
    <div className="game">
      <header className="play-top">
        <strong>{view.playerName}</strong>
        <span className="score" data-testid="score">{view.score} балів</span>
      </header>
      {offline ? <p className="status status-offline" role="status">Немає з&apos;єднання — відновлюємо…</p> : null}
      {!offline && degraded && view.phase !== "finished" ? (
        <p className="status status-offline" role="status" data-testid="live-degraded">
          Сервер у резервному режимі: нові питання можуть з&apos;являтися із затримкою до секунди. Гра триває, відповіді зберігаються.
        </p>
      ) : null}

      {view.phase === "lobby" ? (
        <div className="card center">
          <h1>Ви в грі!</h1>
          <p className="muted">Чекаємо, поки ведучий почне. Питань: {view.questionCount}.</p>
          <button className="btn small" onClick={onLeave}>Вийти</button>
        </div>
      ) : null}

      {view.phase === "paused" ? (
        <div className="card center">
          <h1>Пауза</h1>
          <p className="muted">Ведучий призупинив гру. Час не йде.</p>
        </div>
      ) : null}

      {view.phase === "question" && q ? (
        <section className="card">
          <div className="q-head">
            <span className="tag">{KIND_LABEL[q.kind]}</span>
            <span className="muted small">
              {q.idx + 1} / {view.questionCount}
            </span>
            <span className="spacer" />
            <strong className="timer" data-testid="timer">{remaining === null ? "" : `${Math.ceil(remaining / 1000)} с`}</strong>
          </div>
          <h2>{q.text}</h2>
          {/* eslint-disable-next-line @next/next/no-img-element -- own /api/images, already ≤ 2 MB */}
          {q.imageUrl ? <img className="play-image" src={q.imageUrl} alt="" /> : null}
          {view.answered ? (
            <p className="status" role="status" data-testid="answer-state">Відповідь прийнято. Чекаємо на інших…</p>
          ) : sending && sending.idx === q.idx ? (
            <p className="status status-saving" role="status" data-testid="answer-state">Надсилаємо відповідь…</p>
          ) : answerNote ? (
            <p className="status status-error" role="status">{answerNote}</p>
          ) : (
            <AnswerInput
              key={q.idx}
              q={q}
              timeUp={remaining === 0}
              onSubmit={(payload) => {
                const started = shownAt.current?.idx === q.idx ? shownAt.current.at : performance.now();
                void send({ token: session.token, idx: q.idx, requestId: crypto.randomUUID(), payload, clientElapsedMs: Math.round(performance.now() - started) });
              }}
            />
          )}
        </section>
      ) : null}

      {(view.phase === "reveal" || view.phase === "finished") && view.result && q ? (
        <section className="card center" data-testid="result">
          {view.phase === "finished" ? <h1>Гру завершено</h1> : null}
          <h2 className={view.result.correct ? "ok" : "bad"}>
            {!view.result.answered ? "Без відповіді" : view.result.correct ? `Правильно! +${view.result.points}` : "Неправильно"}
          </h2>
          <p>
            Правильна відповідь: <strong><AnswerText answer={view.result.correctAnswer} options={q.options} kind={q.kind} /></strong>
          </p>
          <p className="big-number">
            {view.result.rank} місце з {view.result.players}
          </p>
          <p className="muted">
            {view.result.score} балів
            {view.result.gapToNext !== null ? ` · до наступного місця ${view.result.gapToNext}` : " · ви попереду"}
          </p>
          {view.phase === "finished" ? <button className="btn" onClick={onLeave}>Нова гра</button> : <p className="muted small">Чекаємо на наступне питання…</p>}
        </section>
      ) : null}

      {view.phase === "finished" && !view.result ? (
        <div className="card center">
          <h1>Гру завершено</h1>
          <button className="btn" onClick={onLeave}>Нова гра</button>
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ answer inputs

function AnswerInput({ q, timeUp, onSubmit }: { q: PublicQuestion; timeUp: boolean; onSubmit: (p: AnswerPayload) => void }) {
  const [picked, setPicked] = useState<number[]>([]);
  const [order, setOrder] = useState<number[]>(() => q.options.map((_, i) => i));
  const [num, setNum] = useState("");

  if (timeUp) return <p className="muted">Час вийшов.</p>;

  if (q.kind === "single") {
    return (
      <div className="choices">
        {q.options.map((o, i) => (
          <button key={i} className="btn choice" onClick={() => onSubmit({ kind: "choice", indexes: [i] })}>
            {o}
          </button>
        ))}
      </div>
    );
  }
  if (q.kind === "multi") {
    return (
      <div className="choices">
        {q.options.map((o, i) => (
          <button
            key={i}
            className={`btn choice${picked.includes(i) ? " picked" : ""}`}
            aria-pressed={picked.includes(i)}
            onClick={() => setPicked((p) => (p.includes(i) ? p.filter((x) => x !== i) : [...p, i]))}
          >
            {o}
          </button>
        ))}
        <button className="btn primary big" disabled={picked.length === 0} onClick={() => onSubmit({ kind: "choice", indexes: [...picked].sort((a, b) => a - b) })}>
          Відповісти
        </button>
      </div>
    );
  }
  if (q.kind === "order") {
    const move = (pos: number, d: -1 | 1) =>
      setOrder((o) => {
        const n = [...o];
        const t = pos + d;
        if (t < 0 || t >= n.length) return o;
        [n[pos], n[t]] = [n[t] as number, n[pos] as number];
        return n;
      });
    return (
      <div className="choices">
        <ol className="order-list">
          {order.map((optIdx, pos) => (
            <li key={optIdx}>
              <span className="grow">{q.options[optIdx]}</span>
              <button className="btn small" aria-label="Вище" disabled={pos === 0} onClick={() => move(pos, -1)}>↑</button>
              <button className="btn small" aria-label="Нижче" disabled={pos === order.length - 1} onClick={() => move(pos, 1)}>↓</button>
            </li>
          ))}
        </ol>
        <button className="btn primary big" onClick={() => onSubmit({ kind: "choice", indexes: order })}>
          Відповісти
        </button>
      </div>
    );
  }
  const value = Number(num.replace(",", "."));
  return (
    <form
      className="choices"
      onSubmit={(e) => {
        e.preventDefault();
        if (num.trim() !== "" && Number.isFinite(value)) onSubmit({ kind: "number", value });
      }}
    >
      <input inputMode="decimal" value={num} onChange={(e) => setNum(e.target.value)} aria-label="Ваша відповідь" autoFocus />
      <button className="btn primary big" disabled={num.trim() === "" || !Number.isFinite(value)}>
        Відповісти
      </button>
    </form>
  );
}
