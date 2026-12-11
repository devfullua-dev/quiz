import { log } from "./log";
import { tryRedis } from "./redis";

/**
 * Failure counters with a fixed window (used against guessing game codes).
 * Shared between instances through Redis; while Redis is down each instance keeps its own
 * in-memory counters (protection stays on, the limit is per instance until Redis is back).
 */
const mem = new Map<string, { count: number; resetAt: number }>();

function memGet(key: string, now: number): number {
  const e = mem.get(key);
  if (!e || e.resetAt <= now) return 0;
  return e.count;
}

function memHit(key: string, windowSec: number, now: number): number {
  const e = mem.get(key);
  if (!e || e.resetAt <= now) {
    mem.set(key, { count: 1, resetAt: now + windowSec * 1000 });
    if (mem.size > 50_000) for (const [k, v] of mem) if (v.resetAt <= now) mem.delete(k);
    return 1;
  }
  e.count++;
  return e.count;
}

export async function failures(key: string): Promise<number> {
  const now = Date.now();
  const r = await tryRedis("rl.get", async (c) => Number((await c.get(`rl:${key}`)) ?? 0), -1);
  return r >= 0 ? Math.max(r, memGet(key, now)) : memGet(key, now);
}

export async function recordFailure(key: string, windowSec: number): Promise<number> {
  const now = Date.now();
  const local = memHit(key, windowSec, now);
  const shared = await tryRedis(
    "rl.incr",
    async (c) => {
      const res = await c.multi().incr(`rl:${key}`).expire(`rl:${key}`, windowSec, "NX").exec();
      return Number(res?.[0]?.[1] ?? 0);
    },
    -1,
  );
  return Math.max(local, shared);
}

export async function isLimited(keys: string[], limit: number): Promise<string | null> {
  for (const k of keys) {
    if ((await failures(k)) >= limit) {
      log.warn("ratelimit.blocked", { key: k, limit });
      return k;
    }
  }
  return null;
}

/** Client IP as seen by the load balancer: nginx OVERWRITES X-Forwarded-For with the peer address (nginx.conf). */
export function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  const first = xff?.split(",")[0]?.trim();
  return first || req.headers.get("x-real-ip") || "local";
}

/** Test helper: forget local counters. */
export function resetLocalLimits(): void {
  mem.clear();
}
