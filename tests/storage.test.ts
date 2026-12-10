import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { config, DEFAULT_READ_DELAY_MS, DEFAULT_WRITE_DELAY_MS } from "../src/lib/config";
import { closePool, db } from "../src/lib/db";
import { addLogSink, type LogLine } from "../src/lib/log";

let lines: LogLine[] = [];
let detach: () => void = () => undefined;
const saved = { read: process.env.STORAGE_READ_DELAY_MS, write: process.env.STORAGE_WRITE_DELAY_MS };

beforeEach(() => {
  // The real latencies of the spec.
  process.env.STORAGE_READ_DELAY_MS = "150";
  process.env.STORAGE_WRITE_DELAY_MS = "250";
  lines = [];
  detach = addLogSink((l) => lines.push(l));
});
afterEach(() => {
  detach();
  process.env.STORAGE_READ_DELAY_MS = saved.read;
  process.env.STORAGE_WRITE_DELAY_MS = saved.write;
});
afterAll(async () => {
  await closePool();
});

const storageLines = () => lines.filter((l) => l.evt === "storage");
const TIMER_SLACK = 3; // setTimeout may fire a hair early on some platforms

describe("slow storage wrapper", () => {
  it("defaults to 150 ms per read and 250 ms per write", () => {
    const env = { ...process.env };
    delete process.env.STORAGE_READ_DELAY_MS;
    delete process.env.STORAGE_WRITE_DELAY_MS;
    try {
      expect(config.readDelayMs()).toBe(DEFAULT_READ_DELAY_MS);
      expect(config.writeDelayMs()).toBe(DEFAULT_WRITE_DELAY_MS);
      expect(DEFAULT_READ_DELAY_MS).toBe(150);
      expect(DEFAULT_WRITE_DELAY_MS).toBe(250);
    } finally {
      Object.assign(process.env, env);
    }
  });

  it("a read takes at least 150 ms and is logged with op, query, rows and duration", async () => {
    const t0 = performance.now();
    const rows = await db.read<{ n: number }>("test.read", "SELECT count(*)::int AS n FROM hosts");
    const took = performance.now() - t0;
    expect(rows[0]?.n).toBe(5);
    expect(took).toBeGreaterThanOrEqual(150 - TIMER_SLACK);
    const [line] = storageLines();
    expect(line).toMatchObject({ evt: "storage", level: "info", op: "read", query: "test.read", rows: 1, delay_ms: 150, instance: "test" });
    expect(line?.ms).toBeGreaterThanOrEqual(150 - TIMER_SLACK);
    expect(typeof line?.exec_ms).toBe("number");
  });

  it("a write takes at least 250 ms and is logged as a write", async () => {
    const t0 = performance.now();
    await db.write("test.write", "UPDATE hosts SET name = name WHERE slug = $1", ["olena"]);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(250 - TIMER_SLACK);
    expect(storageLines()[0]).toMatchObject({ op: "write", query: "test.write", rows: 1, delay_ms: 250 });
  });

  it("every statement inside a transaction pays its latency and is tagged with the tx name", async () => {
    const t0 = performance.now();
    await db.tx("test.tx", async (q) => {
      await q.read("tx.read", "SELECT 1");
      await q.write("tx.write", "UPDATE hosts SET name = name WHERE slug = 'olena'");
    });
    expect(performance.now() - t0).toBeGreaterThanOrEqual(400 - TIMER_SLACK);
    expect(storageLines().map((l) => [l.op, l.query, l.tx])).toEqual([
      ["read", "tx.read", "test.tx"],
      ["write", "tx.write", "test.tx"],
    ]);
    expect(lines.find((l) => l.evt === "storage.tx")).toMatchObject({ tx: "test.tx", result: "commit" });
  });

  it("a failed statement is logged as a warning with the error and duration; a failed tx rolls back", async () => {
    await expect(db.read("test.bad", "SELECT * FROM no_such_table")).rejects.toThrow();
    expect(storageLines()[0]).toMatchObject({ level: "warn", op: "read", query: "test.bad", code: "42P01" });
    await expect(
      db.tx("test.tx_fail", async (q) => {
        await q.write("tx.rename", "UPDATE hosts SET name = 'X' WHERE slug = 'olena'");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(lines.find((l) => l.evt === "storage.tx")).toMatchObject({ tx: "test.tx_fail", result: "rollback" });
    const after = await db.read<{ name: string }>("test.check", "SELECT name FROM hosts WHERE slug = 'olena'");
    expect(after[0]?.name).not.toBe("X");
  });

  it("latency is applied without holding a connection: parallel reads overlap instead of queueing", async () => {
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.read(`test.par.${i}`, "SELECT 1")));
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(150 - TIMER_SLACK);
    expect(took).toBeLessThan(150 * 5); // 20 sequential reads would take >= 3 000 ms
    expect(storageLines()).toHaveLength(20);
  });

  it("LOG_STORAGE=false silences successful calls but still reports failures", async () => {
    process.env.LOG_STORAGE = "false";
    try {
      await db.read("test.quiet", "SELECT 1");
      expect(storageLines()).toHaveLength(0);
      await expect(db.read("test.quiet_bad", "SELECT * FROM nope")).rejects.toThrow();
      expect(storageLines()).toHaveLength(1);
    } finally {
      delete process.env.LOG_STORAGE;
    }
  });
});
