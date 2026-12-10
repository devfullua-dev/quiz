import { parseArgs } from "node:util";
import { Client } from "pg";
import { config } from "../src/lib/config";
import type { QuestionDef } from "../src/lib/domain/questions";
import { log } from "../src/lib/log";
import type { AnswerKey } from "../src/sim/bot";
import { HttpTransport } from "../src/sim/http-transport";
import { runSimulation } from "../src/sim/run";

/**
 * Bot simulator CLI: N participants join a running game by its code through the public
 * participant API (the same endpoints as /play, via the load balancer) and play until it ends.
 *
 *   pnpm simulator --code 123456 --bots 30 [--base http://localhost:8091] [--seed 7] [--oracle] [--scale 1]
 *
 * --oracle reads the answer key of that game from the DB so that bot accuracy is meaningful
 *          (without it bots guess). It never goes through the participant API.
 */
const { values } = parseArgs({
  options: {
    base: { type: "string", default: process.env.BASE_URL ?? "http://localhost:8091" },
    code: { type: "string", default: process.env.SIM_CODE },
    bots: { type: "string", default: process.env.SIM_BOTS ?? "20" },
    seed: { type: "string", default: process.env.SIM_SEED ?? String(Date.now() % 100_000) },
    scale: { type: "string", default: process.env.SIM_TIME_SCALE ?? "1" },
    poll: { type: "string", default: process.env.SIM_POLL_MS ?? "500" },
    oracle: { type: "boolean", default: process.env.SIM_ORACLE === "true" },
  },
});

async function loadKey(code: string): Promise<AnswerKey> {
  const c = new Client({ connectionString: config.databaseUrl() });
  await c.connect();
  try {
    const rows = await c.query<{ idx: number; kind: QuestionDef["kind"]; options: string[]; correct: QuestionDef["correct"] }>(
      `SELECT gq.idx, gq.kind, gq.options, gq.correct FROM game_questions gq
       JOIN games g ON g.id = gq.game_id WHERE g.code = $1 AND g.status <> 'finished'`,
      [code],
    );
    const byIdx = new Map(rows.rows.map((r) => [r.idx, { kind: r.kind, options: r.options, correct: r.correct }]));
    return (idx) => byIdx.get(idx) ?? null;
  } finally {
    await c.end();
  }
}

async function main(): Promise<void> {
  const code = values.code;
  if (!code || !/^\d{6}$/.test(code)) {
    console.error("Вкажіть шестизначний код активної гри: pnpm simulator --code 123456 --bots 30");
    process.exit(2);
  }
  const bots = Number(values.bots);
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  process.on("SIGTERM", () => ac.abort());
  log.info("sim.start", { base: values.base, code, bots, seed: Number(values.seed), oracle: values.oracle });
  const report = await runSimulation({
    transport: new HttpTransport(values.base),
    code,
    bots,
    seed: Number(values.seed),
    timeScale: Number(values.scale),
    pollMs: Number(values.poll),
    answerKey: values.oracle ? await loadKey(code) : undefined,
    signal: ac.signal,
    joinSpreadMs: Math.min(5_000, bots * 20),
  });
  const { stats, ...summary } = report;
  log.info("sim.done", { ...summary, joinErrors: stats.filter((s) => s.joinError).map((s) => s.joinError) });
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
