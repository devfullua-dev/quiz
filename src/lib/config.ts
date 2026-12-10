/**
 * Centralised runtime configuration. Values are read lazily (functions), so tests and scripts
 * can override process.env before the first call.
 */
function num(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
}

export const DEFAULT_READ_DELAY_MS = 150;
export const DEFAULT_WRITE_DELAY_MS = 250;

export const config = {
  databaseUrl: () => process.env.DATABASE_URL ?? "postgres://quiz:quiz@localhost:5441/quiz",
  redisUrl: () => process.env.REDIS_URL ?? "redis://localhost:6391",
  sessionSecret: () => process.env.SESSION_SECRET ?? "dev-only-secret-change-me",
  instanceId: () => process.env.INSTANCE_ID ?? `local-${process.pid}`,
  readDelayMs: () => num("STORAGE_READ_DELAY_MS", DEFAULT_READ_DELAY_MS),
  writeDelayMs: () => num("STORAGE_WRITE_DELAY_MS", DEFAULT_WRITE_DELAY_MS),
  logStorage: () => (process.env.LOG_STORAGE ?? "true") !== "false",
  dbPoolSize: () => num("DB_POOL_SIZE", 25),
  /** Separate small pool for long exports (CSV): a slow download never starves the game. */
  exportPoolSize: () => num("EXPORT_POOL_SIZE", 3),
  /** Redis channel prefix of the live bus (pub/sub ignores the DB index, so tests use their own). */
  busPrefix: () => process.env.BUS_PREFIX ?? "quiz:game:",
  cookieSecure: () => process.env.COOKIE_SECURE === "true",
};
