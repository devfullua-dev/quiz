import type { QuestionData, QuizMeta, SaveResult, ServerMeta, ServerQuestion, ServerQuiz } from "./types";

/**
 * Editor synchronisation engine (framework-agnostic; the React editor subscribes to it).
 *
 * Autosave without a "Save" button:
 *  - every edit marks the item dirty, is written to a local draft store (localStorage) at once,
 *    and is sent to the server after a short debounce;
 *  - when the tab is hidden or closed, `flush(true)` sends every pending item with
 *    `fetch(..., { keepalive: true })`, which survives page unload;
 *  - if even that does not get through, the draft in localStorage is re-applied the next time the
 *    editor opens (or reported as a conflict if the server copy changed meanwhile).
 *
 * Two tabs: each item (the quiz meta and every question) has a server `version`. A save is based
 * on the version the tab last saw; if another tab saved first, the server answers with its copy
 * and the item enters a `conflict` state — nothing is overwritten until the author chooses
 * "mine" or "theirs". Edits to different questions never conflict. Background `refresh()` pulls
 * changes made elsewhere into items this tab has not touched.
 */
export class OfflineError extends Error {
  constructor(message = "offline") {
    super(message);
    this.name = "OfflineError";
  }
}

export interface EditorApi {
  load(): Promise<ServerQuiz>;
  saveQuestion(id: number, baseVersion: number, data: QuestionData, keepalive: boolean): Promise<SaveResult<ServerQuestion>>;
  saveMeta(baseVersion: number, meta: QuizMeta, keepalive: boolean): Promise<SaveResult<ServerMeta>>;
  addQuestion(data?: QuestionData): Promise<ServerQuestion>;
  deleteQuestion(id: number, baseVersion: number): Promise<{ ok: true } | { ok: false; conflict: ServerQuestion }>;
  reorder(ids: number[]): Promise<boolean>;
}

export interface DraftStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type SyncStatus = "saved" | "saving" | "pending" | "offline" | "conflict" | "error";

export interface ItemView<T> {
  key: string;
  id: number | null;
  version: number;
  draft: T;
  dirty: boolean;
  saving: boolean;
  offline: boolean;
  /** Server refused the draft (validation); not retried until the next edit. */
  error: string | null;
  conflict: null | { op: "save" | "delete"; theirs: T | null; theirsVersion: number | null };
}

export interface EditorSnapshot {
  status: SyncStatus;
  meta: ItemView<QuizMeta>;
  questions: ItemView<QuestionData>[];
}

type Data = QuestionData | QuizMeta;

interface Entry {
  key: string;
  id: number | null;
  version: number;
  server: Data;
  draft: Data;
  dirty: boolean;
  inflight: boolean;
  again: boolean;
  seq: number;
  offline: boolean;
  error: string | null;
  conflict: null | { op: "save" | "delete"; theirs: { version: number; data: Data } | null };
  timer: ReturnType<typeof setTimeout> | null;
}

interface StoredDraft {
  version: number;
  data: Data;
}

export interface EditorSyncOptions {
  quizId: number;
  api: EditorApi;
  store: DraftStore | null;
  debounceMs?: number;
  retryMs?: number;
}

const META = "meta";
const qkey = (id: number) => `q:${id}`;

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function questionData(q: ServerQuestion): QuestionData {
  return { kind: q.kind, text: q.text, options: q.options, correct: q.correct, timeLimitSec: q.timeLimitSec, imageUrl: q.imageUrl };
}
function metaData(m: ServerMeta): QuizMeta {
  return { title: m.title, topic: m.topic };
}

export class EditorSync {
  private entries = new Map<string, Entry>();
  private order: number[] = [];
  private listeners = new Set<() => void>();
  private snapshot: EditorSnapshot | null = null;
  private disposed = false;
  private readonly debounceMs: number;
  private readonly retryMs: number;
  private readonly storeKey: string;

  constructor(private readonly o: EditorSyncOptions) {
    this.debounceMs = o.debounceMs ?? 600;
    this.retryMs = o.retryMs ?? 2000;
    this.storeKey = `quiz-editor-drafts:${o.quizId}`;
  }

  // ------------------------------------------------------------ lifecycle / subscription

  /** Load from the server (or use SSR data) and re-apply drafts left by a closed tab. */
  async init(initial?: ServerQuiz): Promise<void> {
    this.hydrate(initial ?? (await this.o.api.load()));
    this.restoreDrafts();
  }

  /** Synchronous start from server-rendered data (same result on the server and in the browser). */
  hydrate(quiz: ServerQuiz): void {
    this.entries.clear();
    this.entries.set(META, this.fresh(META, null, quiz.meta.version, metaData(quiz.meta)));
    for (const q of quiz.questions) this.entries.set(qkey(q.id), this.fresh(qkey(q.id), q.id, q.version, questionData(q)));
    this.order = quiz.questions.map((q) => q.id);
    this.emit();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): EditorSnapshot => {
    this.snapshot ??= this.buildSnapshot();
    return this.snapshot;
  };

  dispose(): void {
    this.disposed = true;
    for (const e of this.entries.values()) if (e.timer) clearTimeout(e.timer);
    this.listeners.clear();
  }

  // ------------------------------------------------------------ edits

  editMeta(meta: QuizMeta): void {
    this.edit(META, meta);
  }

  editQuestion(id: number, data: QuestionData): void {
    this.edit(qkey(id), data);
  }

  async addQuestion(data?: QuestionData): Promise<number> {
    const q = await this.o.api.addQuestion(data);
    this.entries.set(qkey(q.id), this.fresh(qkey(q.id), q.id, q.version, questionData(q)));
    if (!this.order.includes(q.id)) this.order.push(q.id);
    this.emit();
    return q.id;
  }

  async deleteQuestion(id: number): Promise<void> {
    const e = this.entries.get(qkey(id));
    if (!e) return;
    this.clearTimer(e);
    const r = await this.o.api.deleteQuestion(id, e.version);
    if (r.ok) {
      this.removeEntry(e.key);
    } else {
      e.conflict = { op: "delete", theirs: { version: r.conflict.version, data: questionData(r.conflict) } };
    }
    this.emit();
  }

  async move(id: number, delta: -1 | 1): Promise<void> {
    const i = this.order.indexOf(id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= this.order.length) return;
    const next = [...this.order];
    [next[i], next[j]] = [next[j] as number, next[i] as number];
    this.order = next;
    this.emit();
    const ok = await this.o.api.reorder(next.filter((x) => this.entries.get(qkey(x))?.conflict?.theirs !== null));
    if (!ok) await this.refresh();
  }

  /** Author's decision on a conflicted item: keep this tab's draft ("mine") or the other copy ("theirs"). */
  async resolve(key: string, choice: "mine" | "theirs"): Promise<void> {
    const e = this.entries.get(key);
    if (!e?.conflict) return;
    const { op, theirs } = e.conflict;
    if (choice === "theirs") {
      if (!theirs) {
        this.removeEntry(key);
      } else {
        e.version = theirs.version;
        e.server = theirs.data;
        e.draft = theirs.data;
        e.dirty = false;
        e.conflict = null;
        this.persist();
      }
      this.emit();
      return;
    }
    if (op === "delete" && theirs && e.id !== null) {
      e.version = theirs.version;
      e.conflict = null;
      this.emit();
      await this.deleteQuestion(e.id);
      return;
    }
    if (!theirs) {
      // Deleted in another tab, the author keeps their version: re-create it as a new question.
      const draft = e.draft as QuestionData;
      this.removeEntry(key);
      const id = await this.addQuestion(draft);
      const created = this.entries.get(qkey(id));
      if (created && !deepEqual(created.server, draft)) this.edit(created.key, draft);
      return;
    }
    e.version = theirs.version;
    e.server = theirs.data;
    e.conflict = null;
    e.dirty = true;
    e.seq++;
    this.persist();
    this.emit();
    await this.save(key, false);
  }

  // ------------------------------------------------------------ saving

  /** Send every pending item now. `keepalive` = the page is going away (pagehide / hidden). */
  async flush(keepalive: boolean): Promise<void> {
    await Promise.all([...this.entries.values()].filter((e) => e.dirty && !e.conflict && !e.inflight).map((e) => this.save(e.key, keepalive)));
  }

  /** Pull changes made in other tabs/devices into items this tab has not touched. */
  async refresh(): Promise<void> {
    let quiz: ServerQuiz;
    try {
      quiz = await this.o.api.load();
    } catch {
      return;
    }
    if (this.disposed) return;
    this.merge(META, quiz.meta.version, metaData(quiz.meta));
    const seen = new Set<string>([META]);
    for (const q of quiz.questions) {
      const key = qkey(q.id);
      seen.add(key);
      if (!this.entries.has(key)) this.entries.set(key, this.fresh(key, q.id, q.version, questionData(q)));
      else this.merge(key, q.version, questionData(q));
    }
    for (const e of [...this.entries.values()]) {
      if (seen.has(e.key) || e.inflight || e.conflict) continue;
      if (e.dirty) e.conflict = { op: "save", theirs: null }; // deleted elsewhere while edited here
      else this.removeEntry(e.key);
    }
    const serverOrder = quiz.questions.map((q) => q.id);
    const localOnly = this.order.filter((id) => !serverOrder.includes(id) && this.entries.has(qkey(id)));
    this.order = [...serverOrder, ...localOnly];
    this.emit();
  }

  private merge(key: string, version: number, data: Data): void {
    const e = this.entries.get(key);
    if (!e || version <= e.version || e.inflight || e.conflict) return;
    if (!e.dirty || deepEqual(e.draft, data)) {
      e.version = version;
      e.server = data;
      e.draft = data;
      e.dirty = false;
      this.persist();
    } else {
      this.clearTimer(e);
      e.conflict = { op: "save", theirs: { version, data } };
    }
  }

  private edit(key: string, data: Data): void {
    const e = this.entries.get(key);
    if (!e) return;
    e.draft = data;
    e.error = null;
    e.dirty = !deepEqual(data, e.server) || e.inflight;
    e.seq++;
    this.persist();
    if (e.dirty && !e.conflict) this.schedule(e, this.debounceMs);
    else if (!e.dirty) this.clearTimer(e);
    this.emit();
  }

  private schedule(e: Entry, ms: number): void {
    this.clearTimer(e);
    if (this.disposed) return;
    e.timer = setTimeout(() => {
      e.timer = null;
      void this.save(e.key, false);
    }, ms);
  }

  private clearTimer(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
  }

  private async save(key: string, keepalive: boolean): Promise<void> {
    const e = this.entries.get(key);
    if (!e || !e.dirty || e.conflict) return;
    if (e.inflight) {
      e.again = true;
      return;
    }
    this.clearTimer(e);
    e.inflight = true;
    const seq = e.seq;
    const data = e.draft;
    this.emit();
    let ok: { version: number; data: Data } | null = null;
    let conflict: { version: number; data: Data } | null = null;
    try {
      if (key === META) {
        const r = await this.o.api.saveMeta(e.version, data as QuizMeta, keepalive);
        if (r.ok) ok = { version: r.value.version, data: metaData(r.value) };
        else conflict = r.conflict ? { version: r.conflict.version, data: metaData(r.conflict) } : null;
      } else {
        const r = await this.o.api.saveQuestion(e.id as number, e.version, data as QuestionData, keepalive);
        if (r.ok) ok = { version: r.value.version, data: questionData(r.value) };
        else conflict = r.conflict ? { version: r.conflict.version, data: questionData(r.conflict) } : null;
      }
    } catch (err) {
      e.inflight = false;
      if (err instanceof OfflineError) {
        e.offline = true; // the draft is in the local store; keep retrying until the network is back
        if (!this.disposed) this.schedule(e, this.retryMs);
      } else {
        e.error = err instanceof Error ? err.message : String(err);
      }
      this.emit();
      return;
    }
    e.inflight = false;
    e.offline = false;
    e.error = null;
    if (this.entries.get(key) !== e) return;
    if (ok) {
      e.version = ok.version;
      e.server = ok.data;
      if (e.seq === seq || deepEqual(e.draft, ok.data)) {
        e.draft = ok.data;
        e.dirty = false;
        this.persist();
      } else {
        this.persist(); // newer typing since the request: keep it, now based on the new version
        this.schedule(e, this.debounceMs);
      }
    } else {
      e.conflict = { op: "save", theirs: conflict };
    }
    if (e.again) {
      e.again = false;
      if (e.dirty && !e.conflict) this.schedule(e, 0);
    }
    this.emit();
  }

  // ------------------------------------------------------------ local drafts

  private readDrafts(): Record<string, StoredDraft> {
    if (!this.o.store) return {};
    try {
      const raw = this.o.store.getItem(this.storeKey);
      return raw ? (JSON.parse(raw) as Record<string, StoredDraft>) : {};
    } catch {
      return {};
    }
  }

  private persist(): void {
    if (!this.o.store) return;
    const out: Record<string, StoredDraft> = {};
    for (const e of this.entries.values()) if (e.dirty || e.conflict) out[e.key] = { version: e.version, data: e.draft };
    try {
      if (Object.keys(out).length) this.o.store.setItem(this.storeKey, JSON.stringify(out));
      else this.o.store.removeItem(this.storeKey);
    } catch {
      /* storage full / disabled: the server save path still works */
    }
  }

  /** Re-apply drafts a previously closed tab left in the draft store (browser only, after hydration). */
  restoreDrafts(): void {
    const drafts = this.readDrafts();
    for (const [key, d] of Object.entries(drafts)) {
      const e = this.entries.get(key);
      if (!e) {
        if (!key.startsWith("q:")) continue;
        // The question was deleted on the server after this draft was written.
        const id = Number(key.slice(2));
        const ghost = this.fresh(key, id, d.version, d.data);
        ghost.dirty = true;
        ghost.conflict = { op: "save", theirs: null };
        this.entries.set(key, ghost);
        this.order.push(id);
        continue;
      }
      if (deepEqual(d.data, e.server)) continue; // already saved (e.g. by the keepalive request)
      e.draft = d.data;
      e.dirty = true;
      e.seq++;
      if (d.version === e.version) this.schedule(e, 0);
      else e.conflict = { op: "save", theirs: { version: e.version, data: e.server } };
    }
    this.persist();
    this.emit();
  }

  // ------------------------------------------------------------ helpers

  private fresh(key: string, id: number | null, version: number, data: Data): Entry {
    return { key, id, version, server: data, draft: data, dirty: false, inflight: false, again: false, seq: 0, offline: false, error: null, conflict: null, timer: null };
  }

  private removeEntry(key: string): void {
    const e = this.entries.get(key);
    if (e) this.clearTimer(e);
    this.entries.delete(key);
    if (e?.id !== null && e?.id !== undefined) this.order = this.order.filter((x) => x !== e.id);
    this.persist();
  }

  private emit(): void {
    this.snapshot = null;
    for (const fn of this.listeners) fn();
  }

  private view<T extends Data>(e: Entry): ItemView<T> {
    return {
      key: e.key,
      id: e.id,
      version: e.version,
      draft: e.draft as T,
      dirty: e.dirty,
      saving: e.inflight,
      offline: e.offline,
      error: e.error,
      conflict: e.conflict ? { op: e.conflict.op, theirs: (e.conflict.theirs?.data as T | undefined) ?? null, theirsVersion: e.conflict.theirs?.version ?? null } : null,
    };
  }

  private buildSnapshot(): EditorSnapshot {
    const all = [...this.entries.values()];
    const status: SyncStatus = all.some((e) => e.conflict)
      ? "conflict"
      : all.some((e) => e.error)
        ? "error"
        : all.some((e) => e.offline)
        ? "offline"
        : all.some((e) => e.inflight)
          ? "saving"
          : all.some((e) => e.dirty)
            ? "pending"
            : "saved";
    const meta = this.entries.get(META);
    return {
      status,
      meta: meta ? this.view<QuizMeta>(meta) : { key: META, id: null, version: 0, draft: { title: "", topic: "" }, dirty: false, saving: false, offline: false, error: null, conflict: null },
      questions: this.order.flatMap((id) => {
        const e = this.entries.get(qkey(id));
        return e ? [this.view<QuestionData>(e)] : [];
      }),
    };
  }
}

/** Browser implementation of EditorApi over the quiz REST endpoints. */
export function httpEditorApi(quizId: number, fetchFn: typeof fetch = (i, init) => fetch(i, init)): EditorApi {
  const base = `/api/quizzes/${quizId}`;
  async function call(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await fetchFn(url, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) }, credentials: "same-origin" });
    } catch (e) {
      throw new OfflineError(e instanceof Error ? e.message : String(e));
    }
    if (res.status >= 500) throw new OfflineError(`HTTP ${res.status}`);
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.status >= 400 && res.status !== 409) throw new Error((body as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
    return { status: res.status, body };
  }
  return {
    async load() {
      return (await call(base, { method: "GET", cache: "no-store" })).body as ServerQuiz;
    },
    async saveQuestion(id, baseVersion, data, keepalive) {
      const r = await call(`${base}/questions/${id}`, { method: "PUT", body: JSON.stringify({ baseVersion, data }), keepalive });
      return r.status === 409 ? { ok: false, conflict: (r.body as { conflict: ServerQuestion | null }).conflict } : { ok: true, value: r.body as ServerQuestion };
    },
    async saveMeta(baseVersion, meta, keepalive) {
      const r = await call(base, { method: "PATCH", body: JSON.stringify({ baseVersion, ...meta }), keepalive });
      return r.status === 409 ? { ok: false, conflict: (r.body as { conflict: ServerMeta | null }).conflict } : { ok: true, value: r.body as ServerMeta };
    },
    async addQuestion(data) {
      return (await call(`${base}/questions`, { method: "POST", body: JSON.stringify(data ? { data } : {}) })).body as ServerQuestion;
    },
    async deleteQuestion(id, baseVersion) {
      const r = await call(`${base}/questions/${id}?baseVersion=${baseVersion}`, { method: "DELETE" });
      return r.status === 409 ? { ok: false, conflict: (r.body as { conflict: ServerQuestion }).conflict } : { ok: true };
    },
    async reorder(ids) {
      const r = await call(`${base}/order`, { method: "PUT", body: JSON.stringify({ ids }) });
      return r.status < 300;
    },
  };
}
