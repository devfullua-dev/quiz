import { log } from "../src/lib/log";
import { ensureDatabase, migrate } from "./migrate";
import { seed } from "./seed";

/** Prepare the environment: wait for the DB, create it if needed, apply migrations, idempotent seed. */
async function main(): Promise<void> {
  const retries = Number(process.env.SETUP_RETRIES ?? 30);
  for (let i = 1; ; i++) {
    try {
      await ensureDatabase();
      break;
    } catch (e) {
      if (i >= retries) {
        log.error("setup.db_unreachable", { hint: "Запустіть БД і Redis: docker compose up -d postgres redis" });
        throw e;
      }
      log.info("setup.wait_db", { attempt: i, error: e instanceof Error ? e.message : String(e) });
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  await migrate();
  await seed();
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
