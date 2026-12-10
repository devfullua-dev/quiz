import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { config } from "../src/lib/config";
import { log } from "../src/lib/log";

const MIGRATION_LOCK = 7_310_001;

/**
 * Forward-only SQL migrations from db/migrations, applied in name order, each in a transaction.
 * A Postgres advisory lock makes concurrent runners (two containers starting at once) safe.
 */
export async function migrate(databaseUrl = config.databaseUrl()): Promise<string[]> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK]);
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const dir = process.env.MIGRATIONS_DIR ?? path.join(process.cwd(), "db", "migrations");
    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(path.join(dir, f), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
        await client.query("COMMIT");
        applied.push(f);
        log.info("migration.applied", { name: f });
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK]).catch(() => undefined);
    await client.end();
  }
  return applied;
}

/** Create the target database if it does not exist (local dev and tests). */
export async function ensureDatabase(databaseUrl = config.databaseUrl()): Promise<void> {
  const url = new URL(databaseUrl);
  const name = url.pathname.slice(1);
  url.pathname = "/postgres";
  const c = new Client({ connectionString: url.toString() });
  await c.connect();
  try {
    const r = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (r.rowCount === 0) await c.query(`CREATE DATABASE "${name.replace(/"/g, "")}"`);
  } catch (e) {
    if ((e as { code?: string }).code !== "42P04") throw e; // duplicate_database (race)
  } finally {
    await c.end();
  }
}

const isMain = process.argv[1] !== undefined && /migrate\.(ts|mjs|js)$/.test(process.argv[1]);
if (isMain) {
  ensureDatabase()
    .then(() => migrate())
    .then((a) => log.info("migrations.done", { applied: a.length }))
    .catch((e: unknown) => {
      console.error(e);
      process.exit(1);
    });
}
