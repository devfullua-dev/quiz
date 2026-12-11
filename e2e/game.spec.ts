import { expect, test } from "@playwright/test";
import { createQuiz, joinGame, loginHost, phone } from "./fixtures";

/**
 * A whole game in real browsers: host console, big screen and two phones (separate contexts).
 * Phones poll only every 10 s while their live stream is up, so a phone that switches within a
 * few seconds of a host step got there through SSE + Redis pub/sub (possibly across instances).
 */
const LIVE = { timeout: 6_000 };

test("host runs a game; phones and the big screen follow live; report and CSV", async ({ page, browser }) => {
  const quiz = await createQuiz();
  await loginHost(page);

  // ---- start a game from "Мої вікторини"
  const card = page.locator("li, article, .card").filter({ hasText: quiz.title }).first();
  await card.getByRole("button", { name: "Запустити гру" }).click();
  await expect(page).toHaveURL(/\/host\/\d+$/);
  const gameId = Number(page.url().split("/").pop());
  const code = (await page.getByTestId("game-code").textContent())?.trim() ?? "";
  expect(code).toMatch(/^\d{6}$/);
  await expect(page.locator(".live-dot.on")).toBeVisible(); // live updates connected, bus over Redis

  // ---- big screen + two phones
  const screen = await page.context().newPage();
  await screen.goto(`/screen/${code}`);
  await expect(screen.getByTestId("screen-code")).toHaveText(code);

  const anna = await phone(browser);
  const bohdan = await phone(browser);
  await joinGame(anna, code, "Анна");
  await expect(anna.getByRole("heading", { name: "Ви в грі!" })).toBeVisible();
  await joinGame(bohdan, code, "Богдан");
  await expect(bohdan.getByRole("heading", { name: "Ви в грі!" })).toBeVisible();

  await expect(screen.getByTestId("lobby-count")).toHaveText("Учасників: 2", LIVE);
  await expect(page.getByText("Учасників: 2")).toBeVisible(LIVE);

  // a third phone cannot take a name that is already used (case and spaces ignored)
  const clone = await phone(browser);
  await joinGame(clone, code, " анна ");
  await expect(clone.getByRole("alert")).toBeVisible();
  await clone.context().close();

  // ---- question 1 (single choice): everyone answers -> it ends by itself
  await page.getByRole("button", { name: "Почати гру" }).click();
  await expect(anna.getByRole("heading", { name: "Столиця України?" })).toBeVisible(LIVE);
  await expect(bohdan.getByRole("heading", { name: "Столиця України?" })).toBeVisible(LIVE);
  await expect(screen.getByRole("heading", { name: "Столиця України?" })).toBeVisible(LIVE);
  // nothing on the screen or in the phone's page gives away the key during the question
  expect(await anna.content()).not.toContain('"correct"');

  await anna.getByRole("button", { name: "Київ" }).click();
  await expect(anna.getByTestId("answer-state")).toHaveText(/Відповідь прийнято/);
  await bohdan.getByRole("button", { name: "Одеса" }).click();

  await expect(anna.getByTestId("result")).toContainText("Правильно!", LIVE);
  await expect(bohdan.getByTestId("result")).toContainText("Неправильно", LIVE);
  await expect(bohdan.getByTestId("result")).toContainText("Київ");
  await expect(screen.getByRole("heading", { name: "Таблиця лідерів" })).toBeVisible(LIVE);

  // the phone survives a reload: same participant, same score (token + device id in localStorage)
  const scoreBefore = await anna.getByTestId("score").textContent();
  await anna.reload();
  await expect(anna.getByTestId("score")).toHaveText(scoreBefore ?? "", LIVE);

  // ---- question 2 (number): only Anna answers, the host ends it early
  await page.getByRole("button", { name: "Наступне питання" }).click();
  await expect(anna.getByRole("heading", { name: "Скільки днів у тижні?" })).toBeVisible(LIVE);
  await anna.getByLabel("Ваша відповідь").fill("7");
  await anna.getByLabel("Ваша відповідь").press("Enter");
  await expect(anna.getByTestId("answer-state")).toHaveText(/Відповідь прийнято/);
  await expect(page.getByRole("button", { name: "Завершити питання" })).toBeVisible();
  await page.getByRole("button", { name: "Завершити питання" }).click();
  await expect(bohdan.getByTestId("result")).toContainText("Без відповіді", LIVE);

  // ---- finish
  await page.getByRole("button", { name: "Показати підсумки" }).click();
  await expect(anna.getByRole("heading", { name: "Гру завершено" })).toBeVisible(LIVE);
  await expect(anna.getByTestId("result")).toContainText("1 місце з 2");
  await expect(screen.getByRole("heading", { name: "Підсумки" })).toBeVisible(LIVE);

  // ---- report + CSV (owner only)
  await page.getByRole("link", { name: "Звіт про гру" }).click();
  await expect(page).toHaveURL(new RegExp(`/games/${gameId}$`));
  await expect(page.getByRole("heading", { name: /^Звіт:/ })).toBeVisible();
  await expect(page.locator(".stats")).toContainText("2учасників");
  // distribution per question: Київ (correct) 1, Одеса 1, Львів 0; the number question: "7" once
  const d0 = page.getByTestId("report-distribution-0");
  await expect(d0).toContainText("Правильна відповідь: Київ");
  await expect(d0.locator("li.ok")).toContainText(/Київ ✓\s*1/);
  await expect(d0.locator("li").filter({ hasText: "Одеса" })).toContainText("1");
  await expect(page.getByTestId("report-distribution-1").locator("li.ok")).toContainText(/7 ✓\s*1/);
  // every participant's answer, time and points per question
  const matrix = page.getByTestId("report-matrix");
  const annaRow = matrix.locator("tr").filter({ hasText: "Анна" });
  await expect(annaRow.locator("td.ok")).toHaveCount(2);
  await expect(annaRow.locator("td").nth(1)).toContainText(/Київ\s*\d+\.\d с · \d{3,4}/);
  const bohdanRow = matrix.locator("tr").filter({ hasText: "Богдан" });
  await expect(bohdanRow.locator("td").nth(1)).toContainText(/Одеса\s*\d+\.\d с · 0/);
  await expect(bohdanRow.locator("td").nth(2)).toHaveText("—");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("csv-link").click()]);
  const csv = await (await download.createReadStream()).toArray();
  const text = Buffer.concat(csv as Buffer[]).toString("utf8");
  expect(text.charCodeAt(0)).toBe(0xfeff); // BOM for Excel
  expect(text).toContain("Анна");
  expect(text).toContain("Богдан");

  // a stranger gets neither the report nor the CSV
  const stranger = await phone(browser);
  const res = await stranger.request.get(`/api/games/${gameId}/csv`);
  expect(res.status()).toBe(401);
});
