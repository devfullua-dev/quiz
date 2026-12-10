import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as getQuiz } from "../src/app/api/quizzes/[id]/route";
import { PUT as putQuestion } from "../src/app/api/quizzes/[id]/questions/[qid]/route";
import { closePool } from "../src/lib/db";
import { addQuestion, createQuiz } from "../src/lib/domain/quizzes";
import { EditorSync } from "../src/lib/editor/sync";
import type { QuestionData } from "../src/lib/editor/types";
import type { HostSession } from "../src/lib/session";
import { cookieFor, MemoryStore, req, routeApi, waitFor } from "./helpers/route-api";

const url = process.env.TEST_DATABASE_URL as string;
let c: Client;
let A: HostSession;
let B: HostSession;
let quizId: number;
let q1: number;
let q2: number;

const DEBOUNCE = 20;
const valid = (text: string): QuestionData => ({ kind: "single", text, options: ["Так", "Ні"], correct: [0], timeLimitSec: 20, imageUrl: null });

async function dbQuestion(id: number) {
  return (await c.query<{ text: string; version: number; kind: string }>("SELECT text, version, kind FROM questions WHERE id = $1", [id])).rows[0];
}

function tab(store = new MemoryStore(), s: HostSession = A) {
  const api = routeApi(quizId, s);
  const sync = new EditorSync({ quizId, api, store, debounceMs: DEBOUNCE, retryMs: 30 });
  return { api, sync, store };
}

const q = (sync: EditorSync, id: number) => sync.getSnapshot().questions.find((x) => x.id === id);

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  const hosts = (await c.query<{ id: number; name: string }>("SELECT id, name FROM hosts ORDER BY id LIMIT 2")).rows;
  A = { hostId: hosts[0]?.id as number, name: "A", sid: "a" };
  B = { hostId: hosts[1]?.id as number, name: "B", sid: "b" };
});
beforeEach(async () => {
  quizId = await createQuiz(A, null);
  const first = (await c.query<{ id: number }>("SELECT id FROM questions WHERE quiz_id = $1", [quizId])).rows[0]?.id as number;
  q1 = first;
  q2 = (await addQuestion(A, quizId, valid("Друге")))?.id as number;
});
afterAll(async () => {
  await c.end();
  await closePool();
});

describe("autosave", () => {
  it("saves an edit after a short pause without any Save button", async () => {
    const { sync, store } = tab();
    await sync.init();
    sync.editQuestion(q1, valid("Столиця Франції?"));
    expect(sync.getSnapshot().status).toBe("pending");
    expect(store.size).toBe(1); // the draft is in local storage immediately
    await waitFor(() => sync.getSnapshot().status === "saved");
    expect((await dbQuestion(q1))?.text).toBe("Столиця Франції?");
    expect(store.size).toBe(0);
  });

  it("typing quickly produces few requests and the last text wins", async () => {
    const { sync, api } = tab();
    await sync.init();
    for (const t of ["С", "Ст", "Сто", "Стол", "Столиця"]) sync.editQuestion(q1, valid(t));
    await waitFor(() => sync.getSnapshot().status === "saved");
    expect(api.calls.filter((x) => x.method === "saveQuestion").length).toBeLessThanOrEqual(2);
    expect((await dbQuestion(q1))?.text).toBe("Столиця");
  });

  it("closing the tab right after typing flushes with keepalive", async () => {
    const { sync, api } = tab();
    await sync.init();
    sync.editQuestion(q1, valid("Набрано за мить до закриття"));
    await sync.flush(true); // what pagehide / visibilitychange=hidden does
    sync.dispose();
    expect(api.calls.some((x) => x.method === "saveQuestion" && x.keepalive === true)).toBe(true);
    expect((await dbQuestion(q1))?.text).toBe("Набрано за мить до закриття");
  });

  it("an edit that could not reach the server survives closing the tab and is saved on reopen", async () => {
    const store = new MemoryStore();
    const first = tab(store);
    await first.sync.init();
    first.api.offline = true;
    first.sync.editQuestion(q1, valid("Офлайн-правка"));
    await first.sync.flush(true);
    expect(first.sync.getSnapshot().status).toBe("offline");
    first.sync.dispose(); // tab closed without network
    expect((await dbQuestion(q1))?.text).not.toBe("Офлайн-правка");

    const reopened = tab(store);
    await reopened.sync.init();
    await waitFor(() => reopened.sync.getSnapshot().status === "saved");
    expect((await dbQuestion(q1))?.text).toBe("Офлайн-правка");
    expect(store.size).toBe(0);
  });

  it("an offline edit is retried automatically when the network returns", async () => {
    const { sync, api } = tab();
    await sync.init();
    api.offline = true;
    sync.editQuestion(q2, valid("Повтор після обриву"));
    await waitFor(() => sync.getSnapshot().status === "offline");
    api.offline = false;
    await waitFor(() => sync.getSnapshot().status === "saved");
    expect((await dbQuestion(q2))?.text).toBe("Повтор після обриву");
  });

  it("an invalid draft (time outside 5..120 s) is refused with a message and not retried in a loop", async () => {
    const { sync, api } = tab();
    await sync.init();
    sync.editQuestion(q1, { ...valid("x"), timeLimitSec: 500 });
    await waitFor(() => sync.getSnapshot().status === "error");
    const n = api.calls.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(api.calls.length).toBe(n);
    expect(q(sync, q1)?.error).toMatch(/5 до 120/);
  });

  it("unfinished drafts (empty text) are still saved, so nothing typed is lost", async () => {
    const { sync } = tab();
    await sync.init();
    sync.editQuestion(q1, { ...valid(""), options: ["", ""] });
    await waitFor(() => sync.getSnapshot().status === "saved");
    expect((await dbQuestion(q1))?.text).toBe("");
  });
});

describe("two tabs", () => {
  it("edits to different questions in two tabs are both kept", async () => {
    const t1 = tab();
    const t2 = tab();
    await Promise.all([t1.sync.init(), t2.sync.init()]);
    t1.sync.editQuestion(q1, valid("Вкладка 1"));
    t2.sync.editQuestion(q2, valid("Вкладка 2"));
    await waitFor(() => t1.sync.getSnapshot().status === "saved" && t2.sync.getSnapshot().status === "saved");
    expect((await dbQuestion(q1))?.text).toBe("Вкладка 1");
    expect((await dbQuestion(q2))?.text).toBe("Вкладка 2");
    await t2.sync.refresh();
    expect(q(t2.sync, q1)?.draft.text).toBe("Вкладка 1"); // the other tab's change shows up
  });

  it("the same question edited in two tabs is a conflict, not a silent overwrite", async () => {
    const t1 = tab();
    const t2 = tab();
    await Promise.all([t1.sync.init(), t2.sync.init()]);
    t1.sync.editQuestion(q1, valid("Версія 1"));
    await waitFor(() => t1.sync.getSnapshot().status === "saved");
    t2.sync.editQuestion(q1, valid("Версія 2"));
    await waitFor(() => t2.sync.getSnapshot().status === "conflict");
    expect((await dbQuestion(q1))?.text).toBe("Версія 1"); // nothing overwritten
    const view = q(t2.sync, q1);
    expect(view?.draft.text).toBe("Версія 2");
    expect(view?.conflict?.theirs?.text).toBe("Версія 1");
  });

  it("resolving with 'mine' keeps this tab's version", async () => {
    const t1 = tab();
    const t2 = tab();
    await Promise.all([t1.sync.init(), t2.sync.init()]);
    t1.sync.editQuestion(q1, valid("Їхня"));
    await waitFor(() => t1.sync.getSnapshot().status === "saved");
    t2.sync.editQuestion(q1, valid("Моя"));
    await waitFor(() => t2.sync.getSnapshot().status === "conflict");
    await t2.sync.resolve(`q:${q1}`, "mine");
    await waitFor(() => t2.sync.getSnapshot().status === "saved");
    expect((await dbQuestion(q1))?.text).toBe("Моя");
    // and tab 1, untouched since, picks it up instead of conflicting
    await t1.sync.refresh();
    expect(q(t1.sync, q1)?.draft.text).toBe("Моя");
    expect(t1.sync.getSnapshot().status).toBe("saved");
  });

  it("resolving with 'theirs' drops this tab's draft and shows the saved version", async () => {
    const t1 = tab();
    const t2 = tab();
    await Promise.all([t1.sync.init(), t2.sync.init()]);
    t1.sync.editQuestion(q1, valid("Їхня"));
    await waitFor(() => t1.sync.getSnapshot().status === "saved");
    t2.sync.editQuestion(q1, valid("Моя"));
    await waitFor(() => t2.sync.getSnapshot().status === "conflict");
    await t2.sync.resolve(`q:${q1}`, "theirs");
    expect(q(t2.sync, q1)?.draft.text).toBe("Їхня");
    expect(t2.sync.getSnapshot().status).toBe("saved");
    expect((await dbQuestion(q1))?.text).toBe("Їхня");
  });

  it("a background refresh detects the conflict while this tab still has unsaved typing", async () => {
    const t1 = tab();
    const t2 = new EditorSync({ quizId, api: routeApi(quizId, A), store: new MemoryStore(), debounceMs: 10_000 });
    await Promise.all([t1.sync.init(), t2.init()]);
    t2.editQuestion(q1, valid("Ще не відправлено"));
    t1.sync.editQuestion(q1, valid("Інша вкладка"));
    await waitFor(() => t1.sync.getSnapshot().status === "saved");
    await t2.refresh();
    expect(t2.getSnapshot().status).toBe("conflict");
    expect(q(t2, q1)?.conflict?.theirs?.text).toBe("Інша вкладка");
    t2.dispose();
  });

  it("a question deleted in one tab while edited in another can be restored", async () => {
    const t1 = tab();
    const t2 = tab();
    await Promise.all([t1.sync.init(), t2.sync.init()]);
    await t1.sync.deleteQuestion(q2);
    expect(await dbQuestion(q2)).toBeUndefined();
    t2.sync.editQuestion(q2, valid("Я це редагував"));
    await waitFor(() => t2.sync.getSnapshot().status === "conflict");
    expect(q(t2.sync, q2)?.conflict?.theirs).toBeNull();
    await t2.sync.resolve(`q:${q2}`, "mine");
    await waitFor(() => t2.sync.getSnapshot().status === "saved");
    const texts = (await c.query<{ text: string }>("SELECT text FROM questions WHERE quiz_id = $1", [quizId])).rows.map((r) => r.text);
    expect(texts).toContain("Я це редагував");
  });

  it("deleting a question that another tab just changed asks first", async () => {
    const t1 = tab();
    const t2 = tab();
    await Promise.all([t1.sync.init(), t2.sync.init()]);
    t1.sync.editQuestion(q2, valid("Змінено"));
    await waitFor(() => t1.sync.getSnapshot().status === "saved");
    await t2.sync.deleteQuestion(q2);
    expect(q(t2.sync, q2)?.conflict?.op).toBe("delete");
    expect(await dbQuestion(q2)).toBeDefined();
    await t2.sync.resolve(`q:${q2}`, "mine"); // delete anyway
    expect(await dbQuestion(q2)).toBeUndefined();
  });

  it("title/topic conflicts work the same way", async () => {
    const t1 = tab();
    const t2 = tab();
    await Promise.all([t1.sync.init(), t2.sync.init()]);
    t1.sync.editMeta({ title: "Назва 1", topic: "Історія" });
    await waitFor(() => t1.sync.getSnapshot().status === "saved");
    t2.sync.editMeta({ title: "Назва 2", topic: "" });
    await waitFor(() => t2.sync.getSnapshot().status === "conflict");
    expect(t2.sync.getSnapshot().meta.conflict?.theirs).toEqual({ title: "Назва 1", topic: "Історія" });
    await t2.sync.resolve("meta", "mine");
    await waitFor(() => t2.sync.getSnapshot().status === "saved");
    expect((await c.query("SELECT title, topic FROM quizzes WHERE id = $1", [quizId])).rows[0]).toEqual({ title: "Назва 2", topic: "" });
  });

  it("a draft left by a closed tab conflicts on reopen if the question changed meanwhile", async () => {
    const store = new MemoryStore();
    const closed = tab(store);
    await closed.sync.init();
    closed.api.offline = true;
    closed.sync.editQuestion(q1, valid("Стара чернетка"));
    closed.sync.dispose();
    const other = tab();
    await other.sync.init();
    other.sync.editQuestion(q1, valid("Нова версія"));
    await waitFor(() => other.sync.getSnapshot().status === "saved");
    const reopened = tab(store);
    await reopened.sync.init();
    expect(reopened.sync.getSnapshot().status).toBe("conflict");
    expect(q(reopened.sync, q1)?.draft.text).toBe("Стара чернетка");
    expect(q(reopened.sync, q1)?.conflict?.theirs?.text).toBe("Нова версія");
    expect((await dbQuestion(q1))?.text).toBe("Нова версія");
  });
});

describe("editor API rules", () => {
  it("reorders questions", async () => {
    const { sync } = tab();
    await sync.init();
    await sync.move(q2, -1);
    const pos = (await c.query<{ id: number }>("SELECT id FROM questions WHERE quiz_id = $1 ORDER BY position", [quizId])).rows.map((r) => r.id);
    expect(pos).toEqual([q2, q1]);
  });

  it("another host cannot read or change the quiz", async () => {
    const id = String(quizId);
    const r1 = await getQuiz(req(`/api/quizzes/${id}`, { cookie: cookieFor(B) }), { params: Promise.resolve({ id }) });
    expect(r1.status).toBe(403);
    const r2 = await putQuestion(
      req(`/api/quizzes/${id}/questions/${q1}`, { method: "PUT", cookie: cookieFor(B), body: JSON.stringify({ baseVersion: 1, data: valid("взлом") }) }),
      { params: Promise.resolve({ id, qid: String(q1) }) },
    );
    expect(r2.status).toBe(409); // looks like "not found" to a stranger; nothing changed
    expect(((await r2.json()) as { conflict: unknown }).conflict).toBeNull();
    expect((await dbQuestion(q1))?.text).not.toBe("взлом");
    const anon = await getQuiz(req(`/api/quizzes/${id}`), { params: Promise.resolve({ id }) });
    expect(anon.status).toBe(401);
  });

  it("rejects malformed question data", async () => {
    const id = String(quizId);
    const bad = [{ kind: "essay" }, { ...valid("x"), options: ["a", "b", "c", "d", "e", "f", "g"] }, { ...valid("x"), correct: [7] }, { ...valid("x"), imageUrl: "javascript:alert(1)" }];
    for (const data of bad) {
      const r = await putQuestion(req(`/api/quizzes/${id}/questions/${q1}`, { method: "PUT", cookie: cookieFor(A), body: JSON.stringify({ baseVersion: 1, data }) }), { params: Promise.resolve({ id, qid: String(q1) }) });
      expect(r.status).toBe(400);
    }
  });
});
