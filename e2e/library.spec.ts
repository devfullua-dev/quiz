import { expect, test } from "@playwright/test";
import { loginHost, phone } from "./fixtures";

test("public library: server-rendered search from the URL, no answer keys in the HTML", async ({ page }) => {
  const res = await page.goto("/explore?q=столиці");
  expect(res?.status()).toBe(200);
  const html = (await res?.text()) ?? "";
  expect(html).toContain("Столиці світу для початківців"); // rendered on the server, not fetched later
  expect(html).not.toContain('"correct"');
  await expect(page.getByRole("heading", { name: /Столиці світу для початківців/ }).first()).toBeVisible();
});

test("wrong game code is refused; the host console is not reachable without a session", async ({ browser, page }) => {
  const p = await phone(browser);
  await p.goto("/play");
  await p.getByLabel("Код гри").fill("000000");
  await p.getByLabel("Ваше ім'я").fill("Хтось");
  await p.getByRole("button", { name: "Увійти" }).click();
  await expect(p.getByRole("alert")).toBeVisible();

  const api = await p.request.get("/api/host/games/1");
  expect(api.status()).toBe(401);

  await loginHost(page);
  await expect(page.getByRole("heading", { name: "Мої ігри" })).toBeVisible();
});
