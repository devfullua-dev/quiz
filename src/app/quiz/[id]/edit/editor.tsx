"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { TIME_LIMIT_MAX, TIME_LIMIT_MIN, validateQuestion, type NumberKey, type QuestionKind } from "@/lib/domain/questions";
import { EditorSync, httpEditorApi, type EditorSnapshot, type ItemView, type SyncStatus } from "@/lib/editor/sync";
import { switchKind, type QuestionData, type QuizMeta, type ServerQuiz } from "@/lib/editor/types";

const POLL_MS = 4000;

const STATUS_TEXT: Record<SyncStatus, string> = {
  saved: "Усі зміни збережено",
  saving: "Зберігаю…",
  pending: "Є незбережені зміни…",
  offline: "Немає зв'язку — зміни збережено в браузері, повторюю спробу",
  conflict: "Конфлікт правок — оберіть, яку версію залишити",
  error: "Сервер не прийняв зміну — перевірте поле з помилкою",
};

const KIND_LABEL: Record<QuestionKind, string> = { single: "Один варіант", multi: "Кілька варіантів", number: "Число (за близькістю)", order: "Порядок" };

export function QuizEditor({ initial }: { initial: ServerQuiz }) {
  const [sync] = useState(() => {
    const s = new EditorSync({ quizId: initial.id, api: httpEditorApi(initial.id), store: typeof window === "undefined" ? null : window.localStorage });
    s.hydrate(initial);
    return s;
  });
  const snap: EditorSnapshot = useSyncExternalStore(sync.subscribe, sync.getSnapshot, sync.getSnapshot);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    sync.restoreDrafts();
    const timer = setInterval(() => void sync.refresh(), POLL_MS);
    const onFocus = () => void sync.refresh();
    // Tab hidden or closing: push pending edits with keepalive requests (they outlive the page).
    const onHide = () => {
      if (document.visibilityState === "hidden") void sync.flush(true);
    };
    const onPageHide = () => void sync.flush(true);
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      void sync.flush(true);
      const st = sync.getSnapshot().status;
      if (st === "conflict" || st === "error") e.preventDefault();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onBeforeUnload);
      // Leaving the editor via client navigation: push what is pending (drafts stay in localStorage anyway).
      void sync.flush(true);
    };
  }, [sync]);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      alert(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const meta = snap.meta;
  return (
    <div className="editor">
      <div className={`status status-${snap.status}`} role="status" aria-live="polite" data-testid="save-status">
        {STATUS_TEXT[snap.status]}
      </div>

      <section className="card">
        <label className="field">
          <span>Назва</span>
          <input value={meta.draft.title} maxLength={200} onChange={(e) => sync.editMeta({ ...meta.draft, title: e.target.value })} placeholder="Назва вікторини" />
        </label>
        <label className="field">
          <span>Тема</span>
          <input value={meta.draft.topic} maxLength={100} onChange={(e) => sync.editMeta({ ...meta.draft, topic: e.target.value })} placeholder="Напр., Історія" />
        </label>
        {meta.conflict ? (
          <Conflict
            title="Назву або тему змінили в іншій вкладці"
            mine={<MetaSummary m={meta.draft} />}
            theirs={meta.conflict.theirs ? <MetaSummary m={meta.conflict.theirs} /> : null}
            onMine={() => void run("meta", () => sync.resolve(meta.key, "mine"))}
            onTheirs={() => void run("meta", () => sync.resolve(meta.key, "theirs"))}
          />
        ) : null}
        {meta.error ? <p className="error">{meta.error}</p> : null}
      </section>

      {snap.questions.map((q, i) => (
        <QuestionCard
          key={q.key}
          q={q}
          index={i}
          total={snap.questions.length}
          busy={busy !== null}
          onChange={(d) => {
            if (q.id !== null) sync.editQuestion(q.id, d);
          }}
          onMove={(d) => {
            if (q.id !== null) void run("move", () => sync.move(q.id as number, d));
          }}
          onDelete={() => {
            if (q.id !== null && confirm("Видалити питання?")) void run("delete", () => sync.deleteQuestion(q.id as number));
          }}
          onResolve={(c) => void run("resolve", () => sync.resolve(q.key, c))}
        />
      ))}

      <button className="btn primary" type="button" disabled={busy !== null || snap.questions.length >= 50} onClick={() => void run("add", () => sync.addQuestion())}>
        + Додати питання
      </button>
    </div>
  );
}

function MetaSummary({ m }: { m: QuizMeta }) {
  return (
    <div>
      <b>{m.title || "Без назви"}</b> · {m.topic || "без теми"}
    </div>
  );
}

function Conflict(props: { title: string; mine: ReactNode; theirs: ReactNode | null; mineLabel?: string; theirsLabel?: string; onMine: () => void; onTheirs: () => void }) {
  return (
    <div className="conflict" role="alert">
      <p><b>{props.title}</b></p>
      <div className="conflict-grid">
        <div>
          <div className="muted small">Ваша версія (у цій вкладці)</div>
          {props.mine}
        </div>
        <div>
          <div className="muted small">Інша версія (збережена на сервері)</div>
          {props.theirs ?? <i>видалено</i>}
        </div>
      </div>
      <div className="row">
        <button className="btn primary" type="button" onClick={props.onMine}>{props.mineLabel ?? "Залишити мою"}</button>
        <button className="btn" type="button" onClick={props.onTheirs}>{props.theirsLabel ?? "Взяти іншу"}</button>
      </div>
    </div>
  );
}

function QuestionSummary({ d }: { d: QuestionData }) {
  const key = d.correct;
  return (
    <div className="small">
      <div><b>{d.text || "(порожньо)"}</b> · {KIND_LABEL[d.kind]} · {d.timeLimitSec} с</div>
      {d.kind === "number" ? (
        <div>Відповідь: {(key as NumberKey).value} ± {(key as NumberKey).tolerance}</div>
      ) : (
        <ul>
          {d.options.map((o, i) => (
            <li key={i}>{(key as number[]).includes(i) && d.kind !== "order" ? "✔ " : ""}{o || "(порожньо)"}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function QuestionCard(props: {
  q: ItemView<QuestionData>;
  index: number;
  total: number;
  busy: boolean;
  onChange: (d: QuestionData) => void;
  onMove: (d: -1 | 1) => void;
  onDelete: () => void;
  onResolve: (c: "mine" | "theirs") => void;
}) {
  const { q, index } = props;
  const d = q.draft;
  const problems = validateQuestion(d);
  const set = (patch: Partial<QuestionData>) => props.onChange({ ...d, ...patch });
  const c = q.conflict;
  return (
    <section className={`card question${c ? " has-conflict" : ""}`} data-question-id={q.id ?? undefined}>
      <div className="q-head">
        <h2>Питання {index + 1}</h2>
        <span className="muted small">{q.saving ? "зберігаю…" : q.dirty ? "не збережено" : "збережено"}</span>
        <span className="spacer" />
        <button className="btn small" type="button" disabled={props.busy || index === 0} onClick={() => props.onMove(-1)} aria-label="Вище">↑</button>
        <button className="btn small" type="button" disabled={props.busy || index === props.total - 1} onClick={() => props.onMove(1)} aria-label="Нижче">↓</button>
        <button className="btn small danger" type="button" disabled={props.busy} onClick={props.onDelete}>Видалити</button>
      </div>

      {c ? (
        c.op === "delete" ? (
          <Conflict title="Поки ви видаляли, питання змінили в іншій вкладці" mine={<i>видалити</i>} theirs={c.theirs ? <QuestionSummary d={c.theirs} /> : null}
            mineLabel="Видалити все одно" theirsLabel="Залишити питання" onMine={() => props.onResolve("mine")} onTheirs={() => props.onResolve("theirs")} />
        ) : c.theirs ? (
          <Conflict title="Це питання змінили в іншій вкладці або на іншому пристрої" mine={<QuestionSummary d={d} />} theirs={<QuestionSummary d={c.theirs} />}
            onMine={() => props.onResolve("mine")} onTheirs={() => props.onResolve("theirs")} />
        ) : (
          <Conflict title="Це питання видалили в іншій вкладці" mine={<QuestionSummary d={d} />} theirs={null}
            mineLabel="Відновити моє" theirsLabel="Погодитися з видаленням" onMine={() => props.onResolve("mine")} onTheirs={() => props.onResolve("theirs")} />
        )
      ) : null}

      <div className="row">
        <label className="field grow">
          <span>Тип</span>
          <select value={d.kind} onChange={(e) => props.onChange(switchKind(d, e.target.value as QuestionKind))}>
            {(Object.keys(KIND_LABEL) as QuestionKind[]).map((k) => (
              <option key={k} value={k}>{KIND_LABEL[k]}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Час, с ({TIME_LIMIT_MIN}–{TIME_LIMIT_MAX})</span>
          <IntField value={d.timeLimitSec} min={TIME_LIMIT_MIN} max={TIME_LIMIT_MAX} onCommit={(v) => set({ timeLimitSec: v })} />
        </label>
      </div>

      <label className="field">
        <span>Текст питання</span>
        <textarea value={d.text} maxLength={500} rows={2} onChange={(e) => set({ text: e.target.value })} />
      </label>

      <ImageField url={d.imageUrl} onChange={(imageUrl) => set({ imageUrl })} />

      <Answers d={d} set={set} />

      {problems.length > 0 ? (
        <ul className="warn small">
          {problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      ) : null}
      {q.error ? <p className="error">{q.error}</p> : null}
    </section>
  );
}

function Answers({ d, set }: { d: QuestionData; set: (p: Partial<QuestionData>) => void }) {
  if (d.kind === "number") {
    const key = d.correct as NumberKey;
    return (
      <div className="row">
        <label className="field">
          <span>Правильне число</span>
          <NumField value={key.value} onCommit={(value) => set({ correct: { ...key, value } })} />
        </label>
        <label className="field">
          <span>Допуск ±</span>
          <NumField value={key.tolerance} min={0} onCommit={(tolerance) => set({ correct: { ...key, tolerance } })} />
        </label>
      </div>
    );
  }
  const correct = d.correct as number[];
  const max = d.kind === "single" ? 4 : d.kind === "order" ? 5 : 6;
  const min = d.kind === "order" ? 3 : 2;
  const setOption = (i: number, v: string) => set({ options: d.options.map((o, j) => (j === i ? v : o)) });
  const removeOption = (i: number) => {
    const options = d.options.filter((_, j) => j !== i);
    if (d.kind === "order") return set({ options, correct: options.map((_, j) => j) });
    const next = correct.filter((x) => x !== i).map((x) => (x > i ? x - 1 : x));
    set({ options, correct: d.kind === "single" && next.length === 0 ? [0] : next });
  };
  const addOption = () => {
    const options = [...d.options, ""];
    set({ options, correct: d.kind === "order" ? options.map((_, j) => j) : correct });
  };
  const moveItem = (i: number, delta: -1 | 1) => {
    const j = i + delta;
    if (j < 0 || j >= d.options.length) return;
    const options = [...d.options];
    [options[i], options[j]] = [options[j] as string, options[i] as string];
    set({ options });
  };
  return (
    <fieldset className="answers">
      <legend className="small muted">
        {d.kind === "single" ? "Позначте одну правильну відповідь" : d.kind === "multi" ? "Позначте всі правильні відповіді" : "Запишіть пункти у правильному порядку — учасники побачать їх перемішаними"}
      </legend>
      {d.options.map((o, i) => (
        <div className="option" key={i}>
          {d.kind === "single" ? (
            <input type="radio" checked={correct.includes(i)} onChange={() => set({ correct: [i] })} aria-label={`Правильна: варіант ${i + 1}`} />
          ) : d.kind === "multi" ? (
            <input type="checkbox" checked={correct.includes(i)} aria-label={`Правильна: варіант ${i + 1}`}
              onChange={(e) => set({ correct: e.target.checked ? [...correct, i].sort((a, b) => a - b) : correct.filter((x) => x !== i) })} />
          ) : (
            <span className="order-num">{i + 1}.</span>
          )}
          <input className="grow" value={o} maxLength={200} onChange={(e) => setOption(i, e.target.value)} placeholder={`Варіант ${i + 1}`} />
          {d.kind === "order" ? (
            <>
              <button className="btn small" type="button" onClick={() => moveItem(i, -1)} disabled={i === 0} aria-label="Вище">↑</button>
              <button className="btn small" type="button" onClick={() => moveItem(i, 1)} disabled={i === d.options.length - 1} aria-label="Нижче">↓</button>
            </>
          ) : null}
          <button className="btn small" type="button" onClick={() => removeOption(i)} disabled={d.options.length <= min} aria-label="Прибрати варіант">✕</button>
        </div>
      ))}
      {d.options.length < max ? <button className="btn small" type="button" onClick={addOption}>+ Варіант</button> : null}
    </fieldset>
  );
}

/** Numeric input that keeps the raw text while typing and commits only valid values. */
function NumField({ value, min, onCommit }: { value: number; min?: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    if (Number(text) !== value) setText(String(value));
  }
  return (
    <input
      inputMode="decimal"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value.replace(",", "."));
        if (e.target.value.trim() !== "" && Number.isFinite(n) && (min === undefined || n >= min)) onCommit(n);
      }}
      onBlur={() => setText(String(value))}
    />
  );
}

function IntField({ value, min, max, onCommit }: { value: number; min: number; max: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    setText(String(value));
  }
  return (
    <input
      inputMode="numeric"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (Number.isInteger(n) && n >= min && n <= max) onCommit(n);
      }}
      onBlur={() => {
        const n = Math.round(Number(text));
        const clamped = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : value;
        if (clamped !== value) onCommit(clamped);
        setText(String(clamped));
      }}
    />
  );
}

function ImageField({ url, onChange }: { url: string | null; onChange: (u: string | null) => void }) {
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function upload(file: File) {
    setErr(null);
    setUploading(true);
    try {
      const fd = new FormData();
      fd.set("file", file);
      const res = await fetch("/api/images", { method: "POST", body: fd });
      const body = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !body.url) throw new Error(body.error ?? "Не вдалося завантажити");
      onChange(body.url);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  }
  return (
    <div className="field">
      <span>Картинка (необов&apos;язково, до 2 МБ)</span>
      {url ? (
        <div className="row">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={url} alt="" className="q-image" />
          <button className="btn small" type="button" onClick={() => onChange(null)}>Прибрати</button>
        </div>
      ) : (
        <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" disabled={uploading}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void upload(f);
            e.target.value = "";
          }} />
      )}
      {uploading ? <span className="muted small">Завантажую…</span> : null}
      {err ? <span className="error small">{err}</span> : null}
    </div>
  );
}
