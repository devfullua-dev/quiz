import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import { config } from "./config";
import { errMessage, log } from "./log";

/**
 * Live fan-out of "game N changed" signals between instances.
 *
 *  - Delivery to listeners on THIS instance is local and synchronous: it works with Redis down.
 *  - Other instances learn through Redis PUBLISH on `quiz:game:<id>`; each instance holds one
 *    pattern subscription and ignores its own messages (already delivered locally).
 *  - Redis down: publishing silently degrades to local only, `status()` becomes "local" and the
 *    clients switch to frequent polling (they are told so on their live connection). ioredis keeps
 *    reconnecting and re-subscribes by itself, so cross-instance delivery comes back without a restart.
 *
 * Signals carry no secrets and no state: a client that gets one re-reads its own view with its own
 * credentials, so a lost or duplicated signal can only cost an extra read, never wrong data.
 */
export type GameEventKind = "state" | "activity";

export interface GameEvent {
  game: number;
  kind: GameEventKind;
}

type Listener = (e: GameEvent) => void;

export interface BusOptions {
  instanceId: string;
  redisUrl: string | null;
  /** Channel prefix, `quiz:game:` by default. */
  prefix?: string;
}

export class GameBus {
  private readonly local = new EventEmitter();
  private pub: Redis | null = null;
  private sub: Redis | null = null;
  /** Starts "down" until both connections are ready (a bus without Redis is local-only anyway). */
  private down = true;
  private everUp = false;
  private readonly statusListeners = new Set<(s: "redis" | "local") => void>();

  private readonly prefix: string;

  constructor(private readonly o: BusOptions) {
    this.prefix = o.prefix ?? "quiz:game:";
    this.local.setMaxListeners(0);
    if (o.redisUrl) this.connect(o.redisUrl);
  }

  private connect(url: string): void {
    const opts = {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      retryStrategy: (times: number) => Math.min(250 * times, 3000),
      lazyConnect: false,
    };
    this.pub = new Redis(url, opts);
    // The subscriber connection must queue its (re)subscribe until it is connected.
    this.sub = new Redis(url, { ...opts, enableOfflineQueue: true, maxRetriesPerRequest: null, autoResubscribe: true });
    for (const c of [this.pub, this.sub]) {
      // Mode follows the real connection states only, so a late error from one socket while the
      // other is already back cannot make it flap.
      c.on("error", (e: Error) => this.refreshStatus(e.message));
      c.on("ready", () => this.refreshStatus());
      c.on("close", () => this.refreshStatus("closed"));
      c.on("end", () => this.refreshStatus("closed"));
    }
    this.sub.psubscribe(`${this.prefix}*`).catch((e: unknown) => log.warn("bus.subscribe_failed", { error: errMessage(e) }));
    this.sub.on("pmessage", (_pattern: string, channel: string, message: string) => this.onRemote(channel, message));
  }

  private refreshStatus(reason?: string): void {
    const ok = this.pub?.status === "ready" && this.sub?.status === "ready";
    this.setDown(!ok, ok ? undefined : (reason ?? "connecting"));
  }

  private setDown(down: boolean, reason?: string): void {
    if (down === this.down) return;
    this.down = down;
    if (down) log.warn("bus.degraded", { mode: "local", reason });
    else log.info(this.everUp ? "bus.recovered" : "bus.ready", { mode: "redis" });
    if (!down) this.everUp = true;
    for (const l of this.statusListeners) l(this.status());
  }

  private onRemote(channel: string, message: string): void {
    let m: { k?: unknown; from?: unknown };
    try {
      m = JSON.parse(message) as { k?: unknown; from?: unknown };
    } catch {
      return;
    }
    if (m.from === this.o.instanceId) return;
    const game = Number(channel.slice(this.prefix.length));
    if (!Number.isSafeInteger(game) || (m.k !== "state" && m.k !== "activity")) return;
    this.local.emit(`g${game}`, { game, kind: m.k } satisfies GameEvent);
  }

  /** "redis": events reach every instance; "local": only this one (clients should poll more). */
  status(): "redis" | "local" {
    if (!this.pub || !this.sub) return "local";
    return this.pub.status === "ready" && this.sub.status === "ready" && !this.down ? "redis" : "local";
  }

  onStatus(fn: (s: "redis" | "local") => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  publish(game: number, kind: GameEventKind): void {
    this.local.emit(`g${game}`, { game, kind } satisfies GameEvent);
    const pub = this.pub;
    if (!pub || pub.status !== "ready") return;
    pub.publish(`${this.prefix}${game}`, JSON.stringify({ k: kind, from: this.o.instanceId })).catch((e: unknown) => {
      log.warn("bus.publish_failed", { game, kind, error: errMessage(e) });
    });
  }

  subscribe(game: number, fn: Listener): () => void {
    this.local.on(`g${game}`, fn);
    return () => this.local.off(`g${game}`, fn);
  }

  listenerCount(game: number): number {
    return this.local.listenerCount(`g${game}`);
  }

  async close(): Promise<void> {
    this.pub?.disconnect();
    this.sub?.disconnect();
    this.pub = null;
    this.sub = null;
  }
}

const g = globalThis as unknown as { __quizBus?: GameBus };

/** Process-wide bus (one per instance). */
export function bus(): GameBus {
  if (!g.__quizBus) g.__quizBus = new GameBus({ instanceId: config.instanceId(), redisUrl: config.redisUrl(), prefix: config.busPrefix() });
  return g.__quizBus;
}

export function publishGame(game: number, kind: GameEventKind): void {
  bus().publish(game, kind);
}

export async function closeBus(): Promise<void> {
  const b = g.__quizBus;
  g.__quizBus = undefined;
  await b?.close();
}
