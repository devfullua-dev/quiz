import { GET as getQuiz, PATCH as patchMeta } from "../../src/app/api/quizzes/[id]/route";
import { POST as postQuestion } from "../../src/app/api/quizzes/[id]/questions/route";
import { DELETE as deleteQ, PUT as putQuestion } from "../../src/app/api/quizzes/[id]/questions/[qid]/route";
import { PUT as putOrder } from "../../src/app/api/quizzes/[id]/order/route";
import { OfflineError, type EditorApi } from "../../src/lib/editor/sync";
import type { ServerMeta, ServerQuestion, ServerQuiz } from "../../src/lib/editor/types";
import { encodeSession, SESSION_COOKIE, type HostSession } from "../../src/lib/session";

export function cookieFor(s: HostSession): string {
  return `${SESSION_COOKIE}=${encodeSession(s)}`;
}

export function req(url: string, init: RequestInit & { cookie?: string } = {}): Request {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.body && !headers.has("content-type") && typeof init.body === "string") headers.set("content-type", "application/json");
  return new Request(`http://localhost${url}`, { ...init, headers });
}

const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });

export interface RouteApi extends EditorApi {
  /** Simulate losing the network: every call throws OfflineError. */
  offline: boolean;
  calls: { method: string; keepalive?: boolean }[];
}

/**
 * EditorApi that calls the real route handlers in-process (same validation, storage and
 * conflict logic as over HTTP) on behalf of one host session — "one browser tab".
 */
export function routeApi(quizId: number, s: HostSession): RouteApi {
  const cookie = cookieFor(s);
  const id = String(quizId);
  const api: RouteApi = {
    offline: false,
    calls: [],
    async load() {
      guard("load");
      const r = await getQuiz(req(`/api/quizzes/${id}`, { cookie }), ctx({ id }));
      if (r.status !== 200) throw new Error(`load ${r.status}`);
      return (await r.json()) as ServerQuiz;
    },
    async saveQuestion(qid, baseVersion, data, keepalive) {
      guard("saveQuestion", keepalive);
      const r = await putQuestion(req(`/api/quizzes/${id}/questions/${qid}`, { method: "PUT", cookie, body: JSON.stringify({ baseVersion, data }) }), ctx({ id, qid: String(qid) }));
      const body = (await r.json()) as ServerQuestion & { conflict?: ServerQuestion | null; error?: string };
      if (r.status === 409) return { ok: false, conflict: body.conflict ?? null };
      if (r.status !== 200) throw new Error(body.error ?? `save ${r.status}`);
      return { ok: true, value: body };
    },
    async saveMeta(baseVersion, meta, keepalive) {
      guard("saveMeta", keepalive);
      const r = await patchMeta(req(`/api/quizzes/${id}`, { method: "PATCH", cookie, body: JSON.stringify({ baseVersion, ...meta }) }), ctx({ id }));
      const body = (await r.json()) as ServerMeta & { conflict?: ServerMeta | null; error?: string };
      if (r.status === 409) return { ok: false, conflict: body.conflict ?? null };
      if (r.status !== 200) throw new Error(body.error ?? `meta ${r.status}`);
      return { ok: true, value: body };
    },
    async addQuestion(data) {
      guard("addQuestion");
      const r = await postQuestion(req(`/api/quizzes/${id}/questions`, { method: "POST", cookie, body: JSON.stringify(data ? { data } : {}) }), ctx({ id }));
      if (r.status !== 201) throw new Error(`add ${r.status}`);
      return (await r.json()) as ServerQuestion;
    },
    async deleteQuestion(qid, baseVersion) {
      guard("deleteQuestion");
      const r = await deleteQ(req(`/api/quizzes/${id}/questions/${qid}?baseVersion=${baseVersion}`, { method: "DELETE", cookie }), ctx({ id, qid: String(qid) }));
      if (r.status === 409) return { ok: false, conflict: ((await r.json()) as { conflict: ServerQuestion }).conflict };
      return { ok: true };
    },
    async reorder(ids) {
      guard("reorder");
      const r = await putOrder(req(`/api/quizzes/${id}/order`, { method: "PUT", cookie, body: JSON.stringify({ ids }) }), ctx({ id }));
      return r.status === 200;
    },
  };
  function guard(method: string, keepalive?: boolean) {
    api.calls.push({ method, keepalive });
    if (api.offline) throw new OfflineError();
  }
  return api;
}

/** In-memory localStorage (survives "closing the tab" = dropping the EditorSync). */
export class MemoryStore {
  private m = new Map<string, string>();
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
  get size(): number {
    return this.m.size;
  }
}

export const waitFor = async (cond: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> => {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
};
