import { errMessage, log } from "./log";
import { finishInactiveGames } from "./domain/host";
import { closeDueQuestions } from "./domain/timers";

/**
 * Background jobs of one instance. Every instance runs them; the database decides who does what
 * (SKIP LOCKED + conditional updates), so running two (or ten) copies is safe and a crashed
 * instance loses nothing: its due work is simply picked up by the next tick of another one.
 */
export const QUESTION_TICK_MS = 1000;
export const SWEEP_TICK_MS = 30_000;

export interface Job {
  name: string;
  everyMs: number;
  run: (nowMs: number) => Promise<unknown>;
}

export const JOBS: Job[] = [
  { name: "close_due_questions", everyMs: QUESTION_TICK_MS, run: (now) => closeDueQuestions(now) },
  { name: "finish_inactive_games", everyMs: SWEEP_TICK_MS, run: (now) => finishInactiveGames(now) },
];

const g = globalThis as unknown as { __quizWorker?: () => void };

/** Start the jobs once per process; returns a stop function. A failing tick (DB down) is logged and retried next time. */
export function startWorker(jobs: Job[] = JOBS): () => void {
  if (g.__quizWorker) return g.__quizWorker;
  const timers = jobs.map((job) => {
    let running = false;
    return setInterval(() => {
      if (running) return; // never overlap a slow tick
      running = true;
      job
        .run(Date.now())
        .catch((e: unknown) => log.warn("worker.tick_failed", { job: job.name, error: errMessage(e) }))
        .finally(() => {
          running = false;
        });
    }, job.everyMs);
  });
  log.info("worker.started", { jobs: jobs.map((j) => j.name) });
  const stop = () => {
    timers.forEach(clearInterval);
    g.__quizWorker = undefined;
  };
  g.__quizWorker = stop;
  return stop;
}
