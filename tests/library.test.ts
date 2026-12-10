import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as copyRoute } from "../src/app/api/quizzes/[id]/copy/route";
import { POST as uploadImage } from "../src/app/api/images/route";
import { GET as getImage } from "../src/app/api/images/[id]/route";
import { POST as createRoute } from "../src/app/api/quizzes/route";
import { closePool } from "../src/lib/db";
import { createGameFromQuiz } from "../src/lib/domain/games";
import { deleteQuestion, getQuizForEditor, saveMeta, saveQuestion, searchPublicQuizzes } from "../src/lib/domain/quizzes";
import type { HostSession } from "../src/lib/session";
import { cookieFor, req } from "./helpers/route-api";

const url = process.env.TEST_DATABASE_URL as string;
let c: Client;
let A: HostSession;
let B: HostSession;

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  const hosts = (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 2")).rows;
  A = { hostId: hosts[0]?.id as number, name: "A", sid: "a" };
  B = { hostId: hosts[1]?.id as number, name: "B", sid: "b" };
});
afterAll(async () => {
  await c.end();
  await closePool();
});

/** Every key anywhere in a value (to prove answer keys are absent, not just unrendered). */
function allKeys(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      allKeys(x, out);
    }
  }
  return out;
}

describe("public search", () => {
  it("finds by title and by topic text, case-insensitively", async () => {
    const byTitle = await searchPublicQuizzes("сонячна", "");
    expect(byTitle.map((c) => c.title)).toEqual(["Сонячна система"]);
    const byTopic = await searchPublicQuizzes("ІСТОР", "");
    expect(byTopic.length).toBeGreaterThanOrEqual(2);
    expect(byTopic.every((c) => c.topic === "Історія" || c.title.toLowerCase().includes("істор"))).toBe(true);
  });

  it("filters by an exact topic and combines with the query", async () => {
    const science = await searchPublicQuizzes("", "Наука");
    expect(science.length).toBe(3);
    expect(science.every((c) => c.topic === "Наука")).toBe(true);
    expect((await searchPublicQuizzes("хімія", "Наука")).map((c) => c.title)).toEqual(["Хімія на кухні"]);
    expect(await searchPublicQuizzes("хімія", "Історія")).toEqual([]);
  });

  it("treats LIKE wildcards in the query literally and never returns private quizzes", async () => {
    expect(await searchPublicQuizzes("%", "")).toEqual([]);
    expect(await searchPublicQuizzes("_", "")).toEqual([]);
    const all = await searchPublicQuizzes("", "");
    expect(all).toHaveLength(10);
    const ids = all.map((x) => x.id);
    const priv = await c.query("SELECT id FROM quizzes WHERE id = ANY($1) AND NOT is_public", [ids]);
    expect(priv.rowCount).toBe(0);
  });

  it("returns no answer keys; order items are not shown in the correct order", async () => {
    const all = await searchPublicQuizzes("", "");
    const keys = allKeys(all);
    expect(keys.has("correct")).toBe(false);
    expect(keys.has("tolerance")).toBe(false);
    expect(keys.has("value")).toBe(false);
    for (const card of all) {
      for (const p of card.preview) {
        if (p.kind === "number") expect(p.options).toEqual([]);
        if (p.kind === "order") expect(p.options).toEqual([...p.options].sort((a, b) => a.localeCompare(b, "uk")));
      }
    }
  });
});

describe("copying a public quiz", () => {
  async function pub(): Promise<number> {
    return (await c.query<{ id: number }>("SELECT id FROM quizzes WHERE is_public ORDER BY id LIMIT 1")).rows[0]?.id as number;
  }

  it("creates the host's own private copy with all questions", async () => {
    const src = await pub();
    const res = await copyRoute(req(`/api/quizzes/${src}/copy`, { method: "POST", cookie: cookieFor(A), body: JSON.stringify({}) }), { params: Promise.resolve({ id: String(src) }) });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: number };
    const row = (await c.query("SELECT owner_id, is_public, copied_from, title FROM quizzes WHERE id = $1", [id])).rows[0];
    const srcRow = (await c.query("SELECT title FROM quizzes WHERE id = $1", [src])).rows[0];
    expect(row).toEqual({ owner_id: A.hostId, is_public: false, copied_from: src, title: srcRow.title });
    const cols = "position, kind, text, options, correct, time_limit_sec, image_url";
    const a = (await c.query(`SELECT ${cols} FROM questions WHERE quiz_id = $1 ORDER BY position`, [src])).rows;
    const b = (await c.query(`SELECT ${cols} FROM questions WHERE quiz_id = $1 ORDER BY position`, [id])).rows;
    expect(b).toEqual(a);
    expect(b).toHaveLength(10);
  });

  it("editing the copy does not change the public original", async () => {
    const src = await pub();
    const res = await copyRoute(req(`/api/quizzes/${src}/copy`, { method: "POST", cookie: cookieFor(A), body: JSON.stringify({}) }), { params: Promise.resolve({ id: String(src) }) });
    const { id } = (await res.json()) as { id: number };
    const copy = await getQuizForEditor(A.hostId, id);
    const first = copy?.questions[0];
    if (!first) throw new Error("no question");
    await saveQuestion(A, id, first.id, first.version, { ...first, text: "Змінено в копії" });
    await saveMeta(A, id, copy.meta.version, { title: "Моя копія", topic: "x" });
    const orig = (await c.query<{ text: string }>("SELECT text FROM questions WHERE quiz_id = $1 AND position = 0", [src])).rows[0];
    expect(orig?.text).not.toBe("Змінено в копії");
    expect((await c.query("SELECT title FROM quizzes WHERE id = $1", [src])).rows[0].title).not.toBe("Моя копія");
  });

  it("a double submit with the same form key creates one copy", async () => {
    const src = await pub();
    const before = Number((await c.query("SELECT count(*) FROM quizzes WHERE owner_id = $1", [B.hostId])).rows[0].count);
    const send = () => copyRoute(req(`/api/quizzes/${src}/copy`, { method: "POST", cookie: cookieFor(B), body: JSON.stringify({ key: "copy-key-123456" }) }), { params: Promise.resolve({ id: String(src) }) });
    const [r1, r2] = await Promise.all([send(), send()]);
    const ids = [((await r1.json()) as { id: number }).id, ((await r2.json()) as { id: number }).id];
    expect(ids[0]).toBe(ids[1]);
    const after = Number((await c.query("SELECT count(*) FROM quizzes WHERE owner_id = $1", [B.hostId])).rows[0].count);
    expect(after).toBe(before + 1);
  });

  it("form copy redirects to the copy's editor; anonymous users go to login; private foreign quizzes are refused", async () => {
    const src = await pub();
    const fd = new FormData();
    fd.set("key", "form-key-abcdefgh");
    const form = await copyRoute(req(`/api/quizzes/${src}/copy`, { method: "POST", cookie: cookieFor(A), body: fd }), { params: Promise.resolve({ id: String(src) }) });
    expect(form.status).toBe(303);
    expect(form.headers.get("location")).toMatch(/\/quiz\/\d+\/edit$/);
    const anon = await copyRoute(req(`/api/quizzes/${src}/copy`, { method: "POST", body: new FormData() }), { params: Promise.resolve({ id: String(src) }) });
    expect(anon.headers.get("location")).toBe("/login");
    const foreign = (await c.query<{ id: number }>("SELECT id FROM quizzes WHERE owner_id = $1 LIMIT 1", [B.hostId])).rows[0]?.id as number;
    const denied = await copyRoute(req(`/api/quizzes/${foreign}/copy`, { method: "POST", cookie: cookieFor(A), body: JSON.stringify({}) }), { params: Promise.resolve({ id: String(foreign) }) });
    expect(denied.status).toBe(403);
  });

  it("creating a new quiz is idempotent per form key", async () => {
    const send = () => createRoute(req("/api/quizzes", { method: "POST", cookie: cookieFor(A), body: JSON.stringify({ key: "create-key-0001" }) }));
    const [r1, r2] = await Promise.all([send(), send()]);
    expect(((await r1.json()) as { id: number }).id).toBe(((await r2.json()) as { id: number }).id);
  });
});

describe("a running game is independent of later template edits", () => {
  it("snapshots the questions at start; editing, deleting and renaming the quiz changes nothing in the game", async () => {
    const quizId = (await c.query<{ id: number }>("SELECT id FROM quizzes WHERE owner_id = $1 AND copied_from IS NULL ORDER BY id LIMIT 1", [A.hostId])).rows[0]?.id as number;
    const g = await createGameFromQuiz(A, quizId);
    if (!g.ok) throw new Error(g.reason);
    expect(g.code).toMatch(/^\d{6}$/);
    const snapshot = async () => (await c.query("SELECT idx, kind, text, options, correct, time_limit_sec FROM game_questions WHERE game_id = $1 ORDER BY idx", [g.gameId])).rows;
    const before = await snapshot();
    expect(before).toHaveLength(10);

    const quiz = await getQuizForEditor(A.hostId, quizId);
    if (!quiz) throw new Error("quiz");
    const [first, second] = quiz.questions;
    if (!first || !second) throw new Error("questions");
    await saveQuestion(A, quizId, first.id, first.version, { ...first, text: "Правка після старту", timeLimitSec: 99 });
    await deleteQuestion(A, quizId, second.id, second.version);
    await saveMeta(A, quizId, quiz.meta.version, { title: "Перейменовано", topic: "" });

    expect(await snapshot()).toEqual(before);
    const game = (await c.query("SELECT title, question_count FROM games WHERE id = $1", [g.gameId])).rows[0];
    expect(game.title).toBe(quiz.meta.title);
    expect(game.question_count).toBe(10);
  });

  it("refuses to start a game from a quiz with unfinished questions or from someone else's quiz", async () => {
    const res = await createRoute(req("/api/quizzes", { method: "POST", cookie: cookieFor(A), body: JSON.stringify({}) }));
    const { id } = (await res.json()) as { id: number };
    const r = await createGameFromQuiz(A, id); // the new quiz has one blank question
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("invalid");
    const foreign = await createGameFromQuiz(B, id);
    expect(foreign).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("question pictures", () => {
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);

  it("uploads an image, serves it with the sniffed type and immutable caching", async () => {
    const fd = new FormData();
    fd.set("file", new Blob([PNG], { type: "text/plain" }), "x.png");
    const res = await uploadImage(req("/api/images", { method: "POST", cookie: cookieFor(A), body: fd }));
    expect(res.status).toBe(201);
    const { url: imgUrl } = (await res.json()) as { url: string };
    expect(imgUrl).toMatch(/^\/api\/images\/[0-9a-f-]{36}$/);
    const id = imgUrl.split("/").pop() as string;
    const got = await getImage(req(imgUrl), { params: Promise.resolve({ id }) });
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(got.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG);
  });

  it("rejects non-images and anonymous uploads", async () => {
    const fd = new FormData();
    fd.set("file", new Blob(["<script>alert(1)</script>"], { type: "image/png" }), "x.png");
    expect((await uploadImage(req("/api/images", { method: "POST", cookie: cookieFor(A), body: fd }))).status).toBe(400);
    const fd2 = new FormData();
    fd2.set("file", new Blob([PNG]), "x.png");
    expect((await uploadImage(req("/api/images", { method: "POST", body: fd2 }))).status).toBe(401);
  });
});
