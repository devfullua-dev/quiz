import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "./config";
import { errMessage, log } from "./log";

/**
 * "Slow storage" access layer — the ONLY way application code talks to PostgreSQL.
 *
 * Every statement is declared as a read (default 150 ms) or a write (default 250 ms). The
 * artificial latency is applied BEFORE the statement is sent, so row locks are held only for the
 * real execution time, not for the simulated latency (hot rows don't become a bottleneck).
 *
 * Every call is logged as `evt=storage` with: op (read|write), query name, rows, delay_ms,
 * exec_ms, total ms, and tx name when inside a transaction. Transactions log `evt=storage.tx`.
 */
export type Row = QueryResultRow;
export type StorageOp = "read" | "write";

export interface Q {
  read<T extends Row = Row>(name: string, sql: string, params?: readonly unknown[]): Promise<T[]>;
  write<T extends Row = Row>(name: string, sql: string, params?: readonly unknown[]): Promise<T[]>;
}

interface Executor {
  query<T extends Row>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
}

const g = globalThis as unknown as { __quizPool?: Pool };

export function pool(): Pool {
  if (!g.__quizPool) {
    g.__quizPool = new Pool({
      connectionString: config.databaseUrl(),
      max: config.dbPoolSize(),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      application_name: `quiz-${config.instanceId()}`,
    });
    g.__quizPool.on("error", (e) => log.error("db.pool_error", { error: e.message }));
  }
  return g.__quizPool;
}

export async function closePool(): Promise<void> {
  const p = g.__quizPool;
  g.__quizPool = undefined;
  if (p) await p.end();
}

export function delayFor(op: StorageOp): number {
  return op === "read" ? config.readDelayMs() : config.writeDelayMs();
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

async function run<T extends Row>(
  ex: Executor,
  op: StorageOp,
  name: string,
  sql: string,
  params: readonly unknown[] | undefined,
  tx: string | undefined,
): Promise<T[]> {
  const started = performance.now();
  const delay = delayFor(op);
  await sleep(delay);
  const execStarted = performance.now();
  try {
    const res = await ex.query<T>(sql, params ? [...params] : undefined);
    if (config.logStorage()) {
      const now = performance.now();
      log.info("storage", {
        op,
        query: name,
        rows: res.rowCount ?? res.rows.length,
        delay_ms: delay,
        exec_ms: Math.round(now - execStarted),
        ms: Math.round(now - started),
        ...(tx ? { tx } : {}),
      });
    }
    return res.rows;
  } catch (e) {
    log.warn("storage", {
      op,
      query: name,
      delay_ms: delay,
      ms: Math.round(performance.now() - started),
      error: errMessage(e),
      code: pgCode(e),
      ...(tx ? { tx } : {}),
    });
    throw e;
  }
}

function makeQ(ex: Executor, tx: string | undefined): Q {
  return {
    read: (name, sql, params) => run(ex, "read", name, sql, params, tx),
    write: (name, sql, params) => run(ex, "write", name, sql, params, tx),
  };
}

const poolExecutor: Executor = {
  query: <T extends Row>(sql: string, params?: unknown[]) => pool().query<T>(sql, params),
};

export const db: Q & { tx<T>(name: string, fn: (q: Q) => Promise<T>): Promise<T> } = {
  ...makeQ(poolExecutor, undefined),
  /** Run `fn` in one transaction; statements inside still pay read/write latency and are logged with `tx`. */
  async tx<T>(name: string, fn: (q: Q) => Promise<T>): Promise<T> {
    const client: PoolClient = await pool().connect();
    const started = performance.now();
    try {
      await client.query("BEGIN");
      const result = await fn(makeQ(client, name));
      await client.query("COMMIT");
      if (config.logStorage()) log.info("storage.tx", { tx: name, ms: Math.round(performance.now() - started), result: "commit" });
      return result;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      log.info("storage.tx", { tx: name, ms: Math.round(performance.now() - started), result: "rollback", error: errMessage(e) });
      throw e;
    } finally {
      client.release();
    }
  },
};

export function pgCode(e: unknown): string | undefined {
  if (typeof e === "object" && e !== null && "code" in e) {
    const c = (e as { code: unknown }).code;
    return typeof c === "string" ? c : undefined;
  }
  return undefined;
}

export const isUniqueViolation = (e: unknown): boolean => pgCode(e) === "23505";
