import { randomUUID } from "node:crypto";
import { expect, type Browser, type Page } from "@playwright/test";
import { Client } from "pg";

export const DB = process.env.DATABASE_URL ?? "postgres://quiz:quiz@localhost:5441/quiz";

export const HOST_NAME = "Олена Коваленко";

export interface E2EQuiz {
  id: number;
  title: string;
}

/**
 * A quiz with known questions owned by the first seed host:
 *  0. single: "Столиця України?" — Київ (index 1)
 *  1. number: "Скільки днів у тижні?" — 7
 */
export async function createQuiz(limitSec = 30): Promise<E2EQuiz> {
  const c = new Client({ connectionString: DB });
  await c.connect();
  try {
    const host = (await c.query<{ id: number }>("SELECT id FROM hosts WHERE name = $1", [HOST_NAME])).rows[0];
    if (!host) throw new Error("seed host not found: run the stack with its seed first");
    const title = `E2E ${randomUUID().slice(0, 8)}`;
    const quiz = (await c.query<{ id: number }>("INSERT INTO quizzes (owner_id, title, topic) VALUES ($1, $2, 'E2E') RETURNING id", [host.id, title])).rows[0]?.id as number;
    await c.query(
      `INSERT INTO questions (quiz_id, position, kind, text, options, correct, time_limit_sec) VALUES
         ($1, 0, 'single', 'Столиця України?', '["Львів","Київ","Одеса"]', '[1]', $2),
         ($1, 1, 'number', 'Скільки днів у тижні?', '[]', '{"value":7,"tolerance":0}', $2)`,
      [quiz, limitSec],
    );
    return { id: quiz, title };
  } finally {
    await c.end();
  }
}

export async function loginHost(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByRole("button", { name: HOST_NAME }).click();
  await expect(page.getByRole("heading", { name: "Мої вікторини" })).toBeVisible();
}

/** A separate browser context = a separate phone (own localStorage / device id). */
export async function phone(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "uk-UA" });
  return ctx.newPage();
}

export async function joinGame(p: Page, code: string, name: string): Promise<void> {
  await p.goto("/play");
  await p.getByLabel("Код гри").fill(code);
  await p.getByLabel("Ваше ім'я").fill(name);
  await p.getByRole("button", { name: "Увійти" }).click();
}
