import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests in a real browser against the running stack (by default the compose
 * load balancer with two instances: `docker compose up -d --build`).
 *
 *   pnpm e2e                         # E2E_BASE_URL=http://localhost:8091
 *   E2E_BASE_URL=http://localhost:3000 pnpm e2e   # against `pnpm dev`
 *
 * Fixtures (an E2E quiz with known questions) are written straight into DATABASE_URL
 * (default: the compose database on localhost:5441).
 */
export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? "http://localhost:8091",
    locale: "uk-UA",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
