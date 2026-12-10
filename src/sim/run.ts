import { int, pick, rng } from "../lib/rand";
import { Bot, PROFILES, type AnswerKey, type BotProfile, type BotStats } from "./bot";
import type { PlayTransport, RejectReason } from "./contract";

export interface SimulationOptions {
  transport: PlayTransport;
  code: string;
  bots: number;
  seed?: number;
  /** Profiles assigned round-robin. Default: fast, average, slow, flaky. */
  mix?: readonly BotProfile[];
  /** Max absolute phone clock skew (ms). Default: 5 minutes. */
  maxClockSkewMs?: number;
  timeScale?: number;
  pollMs?: number;
  answerKey?: AnswerKey;
  signal?: AbortSignal;
  /** Bot names are drawn from this small pool on purpose, so simultaneous joins collide. */
  names?: readonly string[];
  /** Spread joins over this many ms (0 = all at once). */
  joinSpreadMs?: number;
  maxRunMs?: number;
}

export interface SimulationReport {
  bots: number;
  joined: number;
  uniqueNames: boolean;
  answersSent: number;
  accepted: number;
  duplicates: number;
  rejected: Partial<Record<RejectReason, number>>;
  gaveUp: number;
  networkErrors: number;
  disconnects: number;
  tabCloses: number;
  byProfile: Record<string, { bots: number; accepted: number; avgReactionMs: number }>;
  stats: BotStats[];
}

const DEFAULT_NAMES = ["Бот", "Аня", "Олег", "Ната", "Вася", "Іра", "Женя", "Тимур"];

export async function runSimulation(o: SimulationOptions): Promise<SimulationReport> {
  const r = rng(o.seed ?? 1);
  const mix = o.mix ?? [PROFILES.fast, PROFILES.average, PROFILES.slow, PROFILES.flaky];
  const names = o.names ?? DEFAULT_NAMES;
  const maxSkew = o.maxClockSkewMs ?? 5 * 60_000;
  // Device ids are unique per run: a rerun against the same game must not "resume" old bots.
  const runId = Date.now().toString(36);
  const bots = Array.from({ length: o.bots }, (_, i) =>
    new Bot({
      transport: o.transport,
      code: o.code,
      name: pick(r, names),
      deviceId: `sim-${o.seed ?? 1}-${runId}-${String(i).padStart(5, "0")}`,
      profile: mix[i % mix.length] as BotProfile,
      rand: rng((o.seed ?? 1) * 100_003 + i),
      clockSkewMs: int(r, -maxSkew, maxSkew),
      timeScale: o.timeScale,
      pollMs: o.pollMs,
      answerKey: o.answerKey,
      signal: o.signal,
      maxRunMs: o.maxRunMs,
    }),
  );
  const spread = o.joinSpreadMs ?? 0;
  const stats = await Promise.all(
    bots.map(async (b, i) => {
      if (spread > 0) await new Promise((res) => setTimeout(res, Math.floor((i / bots.length) * spread)));
      return b.run();
    }),
  );
  return summarize(stats);
}

export function summarize(stats: BotStats[]): SimulationReport {
  const all = stats.flatMap((s) => s.answers);
  const rejected: Partial<Record<RejectReason, number>> = {};
  for (const a of all) if (a.status === "rejected" && a.reason) rejected[a.reason] = (rejected[a.reason] ?? 0) + 1;
  const byProfile: SimulationReport["byProfile"] = {};
  for (const s of stats) {
    const p = (byProfile[s.profile] ??= { bots: 0, accepted: 0, avgReactionMs: 0 });
    p.bots++;
    p.accepted += s.answers.filter((a) => a.status === "accepted").length;
  }
  for (const [label, p] of Object.entries(byProfile)) {
    const rs = stats.filter((s) => s.profile === label).flatMap((s) => s.answers.filter((a) => !a.double && !a.intendedLate).map((a) => a.reactionMs));
    p.avgReactionMs = rs.length ? Math.round(rs.reduce((x, y) => x + y, 0) / rs.length) : 0;
  }
  const joinedNames = stats.filter((s) => s.joined).map((s) => s.name.toLowerCase());
  return {
    bots: stats.length,
    joined: joinedNames.length,
    uniqueNames: new Set(joinedNames).size === joinedNames.length,
    answersSent: all.length,
    accepted: all.filter((a) => a.status === "accepted").length,
    duplicates: all.filter((a) => a.status === "duplicate").length,
    rejected,
    gaveUp: all.filter((a) => a.status === "gave_up").length,
    networkErrors: stats.reduce((n, s) => n + s.networkErrors, 0),
    disconnects: stats.reduce((n, s) => n + s.disconnects.length, 0),
    tabCloses: stats.reduce((n, s) => n + s.tabCloses, 0),
    byProfile,
    stats,
  };
}
