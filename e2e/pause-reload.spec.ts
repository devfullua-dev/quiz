import { expect, test } from "@playwright/test";
import { Client } from "pg";
import { createQuiz, DB, joinGame, loginHost, phone } from "./fixtures";

/**
 * Regression: the phone saw the question before a pause, the tab was reloaded after it (its
 * performance.now() timer restarts), the participant tapped in the last second and the answer
 * reached the server after the deadline (held 2.5 s on the way). It is inside the +5 s window and
 * was tapped in time, so it must be accepted ("grace") — it used to be rejected as implausible,
 * because the server subtracted the whole pause from a timer that had never run through it.
 */
const LIVE = { timeout: 6_000 };
const PAUSE_MS = 8_000;
const HOLD_ANSWER_MS = 2_500;

test("pause, then a tab reload, then a last-second answer arriving after the deadline: accepted", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const quiz = await createQuiz(10);
  await loginHost(page);
  const card = page.locator("li, article, .card").filter({ hasText: quiz.title }).first();
  await card.getByRole("button", { name: "Запустити гру" }).click();
  await expect(page).toHaveURL(/\/host\/\d+$/);
  const gameId = Number(page.url().split("/").pop());
  const code = (await page.getByTestId("game-code").textContent())?.trim() ?? "";

  const p = await phone(browser);
  await joinGame(p, code, "Оксана");
  await expect(p.getByRole("heading", { name: "Ви в грі!" })).toBeVisible();

  await page.getByRole("button", { name: "Почати гру" }).click();
  await expect(p.getByRole("heading", { name: "Столиця України?" })).toBeVisible(LIVE);

  await page.getByRole("button", { name: "Пауза" }).click();
  await expect(page.getByTestId("phase")).toContainText("Пауза", LIVE);
  await page.waitForTimeout(PAUSE_MS);
  await page.getByRole("button", { name: "Продовжити" }).click();
  await expect(page.getByTestId("phase")).toContainText("Питання триває", LIVE);

  // reload the phone close to the end: its new timer will be ~2 s at the tap, far less than the pause
  await expect(p.getByTestId("timer")).toHaveText("3 с", { timeout: 15_000 });
  await p.reload();
  await expect(p.getByRole("heading", { name: "Столиця України?" })).toBeVisible(LIVE);

  // the answer leaves the phone in the last second and reaches the server 2.5 s later
  await p.route("**/api/play/answer", async (route) => {
    await new Promise((r) => setTimeout(r, HOLD_ANSWER_MS));
    await route.continue();
  });
  await expect(p.getByTestId("timer")).toHaveText("1 с", { timeout: 5_000 });
  await p.getByRole("button", { name: "Київ" }).click();

  await expect(p.getByTestId("result")).toContainText("Правильно!", { timeout: 20_000 });

  const c = new Client({ connectionString: DB });
  await c.connect();
  try {
    const row = (await c.query<{ accept_note: string; client_elapsed_ms: number; paused_ms: number; points: number }>(
      `SELECT a.accept_note, a.client_elapsed_ms, v.paused_ms, a.points
         FROM answers a
         JOIN players pl ON pl.id = a.player_id
         JOIN question_views v ON v.player_id = a.player_id AND v.idx = a.idx
        WHERE pl.game_id = $1`,
      [gameId],
    )).rows[0];
    expect(row?.accept_note).toBe("grace"); // arrived after the deadline, accepted by the +5 s check
    expect(row?.paused_ms).toBeGreaterThanOrEqual(PAUSE_MS); // the pause was recorded against this view
    expect(row?.client_elapsed_ms).toBeLessThan(row?.paused_ms ?? 0); // the reloaded tab's timer never ran through it
    expect(row?.points).toBeGreaterThanOrEqual(500);
  } finally {
    await c.end();
  }
});
