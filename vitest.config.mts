import path from "node:path";
import { defineConfig } from "vitest/config";

const TEST_DB = process.env.TEST_DATABASE_URL ?? "postgres://quiz:quiz@localhost:5441/quiz_test";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
    env: {
      DATABASE_URL: TEST_DB,
      TEST_DATABASE_URL: TEST_DB,
      REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6391/1",
      // Keep the semantics, shrink the waits: most tests are about correctness, not latency.
      // tests/storage.test.ts switches back to the real 150 / 250 ms.
      STORAGE_READ_DELAY_MS: "2",
      STORAGE_WRITE_DELAY_MS: "3",
      LOG_SILENT: "true",
      INSTANCE_ID: "test",
      BUS_PREFIX: "quiz-test:game:",
      WORKER: "off",
      SESSION_SECRET: "test-secret",
    },
  },
});
