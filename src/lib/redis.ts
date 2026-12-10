import { Redis } from "ioredis";
import { config } from "./config";
import { errMessage, log } from "./log";

/**
 * Redis carries speed and live fan-out only (pub/sub between instances, rate limits, leases).
 * PostgreSQL stays the source of truth. Commands fail fast when Redis is down (no offline
 * queue) and ioredis keeps reconnecting on its own, so the site recovers without a restart.
 */
const g = globalThis as unknown as { __quizRedis?: Redis; __quizRedisDown?: boolean };

export function redis(): Redis {
  if (!g.__quizRedis) {
    const r = new Redis(config.redisUrl(), {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      commandTimeout: 1500,
      retryStrategy: (times) => Math.min(250 * times, 3000),
    });
    r.on("ready", () => {
      if (g.__quizRedisDown) log.info("redis.recovered", {});
      g.__quizRedisDown = false;
    });
    r.on("error", (e: Error) => {
      if (!g.__quizRedisDown) log.warn("redis.unavailable", { error: e.message });
      g.__quizRedisDown = true;
    });
    g.__quizRedis = r;
  }
  return g.__quizRedis;
}

export function redisReady(): boolean {
  return redis().status === "ready";
}

/** Health probe: waits briefly for the first connection instead of reporting "connecting" as down. */
export async function redisPing(timeoutMs = 1000): Promise<boolean> {
  const r = redis();
  if (r.status !== "ready") {
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, timeoutMs);
      r.once("ready", done);
      function done() {
        clearTimeout(t);
        r.off("ready", done);
        resolve();
      }
    });
  }
  return tryRedis("ping", async (c) => (await c.ping()) === "PONG", false);
}

/** Run a Redis operation; on any failure return `fallback` instead of throwing. */
export async function tryRedis<T>(op: string, fn: (r: Redis) => Promise<T>, fallback: T): Promise<T> {
  const r = redis();
  if (r.status !== "ready") return fallback;
  try {
    return await fn(r);
  } catch (e) {
    log.warn("redis.op_failed", { op, error: errMessage(e) });
    return fallback;
  }
}

export async function closeRedis(): Promise<void> {
  const r = g.__quizRedis;
  g.__quizRedis = undefined;
  if (r) r.disconnect();
  const { closeBus } = await import("./bus"); // the bus holds its own pub/sub connections
  await closeBus();
}
