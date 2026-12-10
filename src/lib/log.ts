import { config } from "./config";

export type Level = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;
export interface LogLine extends LogFields {
  ts: string;
  level: Level;
  instance: string;
  evt: string;
}

type Sink = (line: LogLine) => void;
const g = globalThis as unknown as { __quizLogSinks?: Set<Sink> };

/** Extra sinks (tests attach one to assert on log lines). Returns a detach function. */
export function addLogSink(fn: Sink): () => void {
  const sinks = (g.__quizLogSinks ??= new Set());
  sinks.add(fn);
  return () => {
    sinks.delete(fn);
  };
}

/**
 * Structured JSON-lines logger. Every line carries the instance id so that the logs of both app
 * instances can be merged (`docker compose logs app1 app2`) and still be attributed.
 */
function write(level: Level, evt: string, fields: LogFields): void {
  const line: LogLine = { ts: new Date().toISOString(), level, instance: config.instanceId(), evt, ...fields };
  for (const s of g.__quizLogSinks ?? []) s(line);
  if (process.env.LOG_SILENT === "true") return;
  const text = JSON.stringify(line);
  if (level === "error" || level === "warn") console.error(text);
  else console.log(text);
}

export const log = {
  debug: (evt: string, f: LogFields = {}) => write("debug", evt, f),
  info: (evt: string, f: LogFields = {}) => write("info", evt, f),
  warn: (evt: string, f: LogFields = {}) => write("warn", evt, f),
  error: (evt: string, f: LogFields = {}) => write("error", evt, f),
};

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
