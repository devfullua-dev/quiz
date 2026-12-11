import { expect, test, type Page } from "@playwright/test";
import { createQuiz, joinGame, loginHost, phone } from "./fixtures";

/**
 * The scenario from the assignment, against the `docker compose up` stack:
 * host starts a game -> three participants join -> one drops the network, answers, comes back ->
 * the host reloads the console and carries on -> the final scores on the phones match the report.
 */
const LIVE = { timeout: 6_000 };

async function scoreOf(p: Page): Promise<number> {
  const t = (await p.getByTestId("score").textContent()) ?? "";
  const m = /(-?\d+)/.exec(t.replace(/\s/g, ""));
  if (!m?.[1]) throw new Error(`no score in "${t}"`);
  return Number(m[1]);
}

test("offline answer + host reload: final scores on the phones equal the report", async ({ page, browser }) => {
  const quiz = await createQuiz();
  await loginHost(page);
  const card = page.locator("li, article, .card").filter({ hasText: quiz.title }).first();
  await card.getByRole("button", { name: "Запустити гру" }).click();
  await expect(page).toHaveURL(/\/host\/\d+$/);
  const gameId = Number(page.url().split("/").pop());
  const code = (await page.getByTestId("game-code").textContent())?.trim() ?? "";
  expect(code).toMatch(/^\d{6}$/);

  const names = ["Анна", "Богдан", "Віра"] as const;
  const phones: Page[] = [];
  for (const n of names) {
    const p = await phone(browser);
    await joinGame(p, code, n);
    await expect(p.getByRole("heading", { name: "Ви в грі!" })).toBeVisible();
    phones.push(p);
  }
  const [anna, bohdan, vira] = phones as [Page, Page, Page];
  await expect(page.getByText("Учасників: 3")).toBeVisible(LIVE);

  // ---- question 1: Віра loses the network, taps an answer, comes back
  await page.getByRole("button", { name: "Почати гру" }).click();
  for (const p of phones) await expect(p.getByRole("heading", { name: "Столиця України?" })).toBeVisible(LIVE);

  await vira.context().setOffline(true);
  await vira.getByRole("button", { name: "Київ" }).click();
  await expect(vira.getByTestId("answer-state")).toHaveText(/Надсилаємо відповідь/);
  await anna.getByRole("button", { name: "Київ" }).click();
  await bohdan.getByRole("button", { name: "Львів" }).click();
  await expect(anna.getByTestId("answer-state")).toHaveText(/Відповідь прийнято/);
  await vira.waitForTimeout(1_500); // still offline: the answer is held on the phone, not lost
  await vira.context().setOffline(false);

  // her retried answer (same requestId) is the last one missing -> the question ends for everyone
  await expect(vira.getByTestId("result")).toContainText("Правильно!", LIVE);
  await expect(anna.getByTestId("result")).toContainText("Правильно!", LIVE);
  await expect(bohdan.getByTestId("result")).toContainText("Неправильно", LIVE);

  // ---- the host reloads the console: same game, same place, the console still works
  await page.reload();
  await expect(page.getByTestId("game-code")).toHaveText(code);
  const next = page.getByRole("button", { name: "Наступне питання" });
  await expect(next).toBeEnabled(LIVE);
  await next.click();

  // ---- question 2 (number)
  for (const p of phones) await expect(p.getByRole("heading", { name: "Скільки днів у тижні?" })).toBeVisible(LIVE);
  for (const [i, p] of phones.entries()) {
    await p.getByLabel("Ваша відповідь").fill(i === 1 ? "8" : "7");
    await p.getByLabel("Ваша відповідь").press("Enter");
  }
  for (const p of phones) await expect(p.getByTestId("result")).toBeVisible(LIVE);

  // ---- final
  await page.getByRole("button", { name: "Показати підсумки" }).click();
  for (const p of phones) await expect(p.getByRole("heading", { name: "Гру завершено" })).toBeVisible(LIVE);
  const seen = new Map<string, number>();
  for (const [i, p] of phones.entries()) seen.set(names[i] as string, await scoreOf(p));
  expect(seen.get("Віра")).toBeGreaterThan(1000); // two correct answers, the offline one counted once
  expect(seen.get("Богдан")).toBe(0);

  // ---- the report shows the same points
  await page.goto(`/games/${gameId}`);
  const rows = page.getByTestId("report-players").locator("tbody tr");
  await expect(rows).toHaveCount(3);
  const report = new Map<string, number>();
  for (const row of await rows.all()) {
    const cells = await row.locator("td").allTextContents();
    report.set((cells[1] ?? "").trim(), Number((cells[2] ?? "").trim()));
  }
  expect(report).toEqual(seen);
});
