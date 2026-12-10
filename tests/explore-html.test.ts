import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cookieFor } from "./helpers/route-api";

/**
 * Real HTTP check of the server-rendered /explore page: a Next.js server is started against the
 * test database and the raw HTML (including the inline RSC payload) is inspected.
 */
const PORT = 3107;
const BASE = `http://127.0.0.1:${PORT}`;
const MARK = "Перевірка-витоку";
let server: ChildProcess;
let c: Client;
let quizId: number;
let hostId: number;

async function waitUp(): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < 120_000) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("next server did not start");
}

beforeAll(async () => {
  c = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await c.connect();
  hostId = (await c.query<{ id: number }>("SELECT id FROM hosts ORDER BY id LIMIT 1")).rows[0]?.id as number;
  // A public quiz whose answers are easy to spot if they leaked: a unique number, a marked option and an order.
  const z = await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title, topic, is_public) VALUES (NULL, $1, 'Тест', true) RETURNING id", [`${MARK} вікторина`]);
  quizId = z.rows[0]?.id as number;
  await c.query(
    `INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec) VALUES
     ($1, 0, 'number', 'Скільки?', '[]', '{"value": 7351902, "tolerance": 3}', 20),
     ($1, 1, 'single', 'Що обрати?', '["Яблуко", "Груша"]', '[1]', 20),
     ($1, 2, 'order', 'Впорядкуйте', '["Ялта", "Бровари", "Анапа"]', '[0, 1, 2]', 20)`,
    [quizId],
  );
  server = spawn(process.execPath, [path.join("node_modules", "next", "dist", "bin", "next"), "dev", "-p", String(PORT), "-H", "127.0.0.1"], {
    env: { ...process.env, NODE_ENV: "development", LOG_SILENT: "true", STORAGE_READ_DELAY_MS: "2", STORAGE_WRITE_DELAY_MS: "3" },
    stdio: "ignore",
  });
  await waitUp();
}, 150_000);

afterAll(async () => {
  server?.kill();
  await c.query("DELETE FROM quizzes WHERE id = $1", [quizId]);
  await c.end();
});

const get = async (p: string, cookie?: string) => {
  const r = await fetch(BASE + p, { headers: cookie ? { cookie } : {} });
  return { status: r.status, html: await r.text() };
};

describe("/explore HTML", () => {
  it("renders results in the first HTML response (SSR, no loading state)", async () => {
    const { status, html } = await get("/explore");
    expect(status).toBe(200);
    expect(html).toContain("Сонячна система");
    expect(html).toContain(`${MARK} вікторина`);
    expect(html).not.toMatch(/Завантаж|loading|spinner/i);
  }, 120_000);

  it("search and topic live in the URL", async () => {
    const byQuery = await get(`/explore?q=${encodeURIComponent("сонячна")}`);
    expect(byQuery.html).toContain("Сонячна система");
    expect(byQuery.html).not.toContain("Усна лічба");
    expect(byQuery.html).toContain('value="сонячна"');
    const byTopic = await get(`/explore?topic=${encodeURIComponent("Математика")}`);
    expect(byTopic.html).toContain("Усна лічба");
    expect(byTopic.html).not.toContain("Сонячна система");
  }, 60_000);

  it("never contains answer keys in the page code", async () => {
    const { html } = await get(`/explore?q=${encodeURIComponent(MARK)}`);
    expect(html).toContain("Скільки?");
    expect(html).not.toContain("7351902"); // the number answer
    expect(html).not.toMatch(/"correct"|\\"correct\\"|tolerance/);
    // single question options are shown, but none is marked
    expect(html).toContain("Яблуко");
    expect(html).not.toContain("✔");
    // order items appear alphabetically, not in the correct order (Ялта, Бровари, Анапа)
    expect(html).toContain("Анапа / Бровари / Ялта");
    expect(html).not.toContain("Ялта / Бровари / Анапа");
  }, 60_000);

  it("shows the copy button only to a logged-in host", async () => {
    const anon = await get("/explore");
    expect(anon.html).not.toContain("Скопіювати до моїх");
    const host = await get("/explore", cookieFor({ hostId, name: "A", sid: "t" }));
    expect(host.html).toContain("Скопіювати до моїх");
  }, 60_000);
});
