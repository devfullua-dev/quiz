import { Client } from "pg";
import { ensureDatabase, migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";

/** Fresh test database for every run: drop schema, migrate, seed. */
export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://quiz:quiz@localhost:5441/quiz_test";
  process.env.LOG_SILENT = "true";
  await ensureDatabase(url);
  const c = new Client({ connectionString: url });
  await c.connect();
  await c.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await c.end();
  await migrate(url);
  await seed({ databaseUrl: url });
}
