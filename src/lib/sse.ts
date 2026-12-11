import { bus, type GameEventKind } from "./bus";
import { config } from "./config";
import type { Push } from "./domain/push";
import { errMessage, log } from "./log";

export const SSE_PING_MS = 15_000;

/**
 * Server-sent events for one game: `hello` (instance + bus mode), `change` {k} on every signal of
 * an accepted kind, `bus` when the instance's bus mode changes, `ping` as a keep-alive (proxies
 * close silent connections). The stream ends when the client disconnects.
 *
 * With `push` (phones), a signal may instead deliver the new question itself (`question` event, see
 * domain/push.ts); signals of one stream are handled in order, so a slow push never overtakes.
 */
export function sseResponse(req: Request, game: number, kinds: readonly GameEventKind[], who: string, push?: Push): Response {
  const enc = new TextEncoder();
  const b = bus();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (event: string, data: unknown): boolean => {
        if (closed) return false;
        try {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };
      let chain = Promise.resolve();
      controller.enqueue(enc.encode("retry: 2000\n\n"));
      send("hello", { instance: config.instanceId(), bus: b.status() });
      const unsub = b.subscribe(game, (e) => {
        if (!kinds.includes(e.kind)) return;
        if (!push) {
          send("change", { k: e.kind });
          return;
        }
        chain = chain.then(async () => {
          let handled = false;
          try {
            handled = await push(e, send);
          } catch (err) {
            log.warn("sse.push_failed", { game, who, error: errMessage(err) });
          }
          if (!handled) send("change", { k: e.kind });
        });
      });
      const unStatus = b.onStatus((s) => send("bus", { bus: s }));
      const ping = setInterval(() => send("ping", { bus: b.status() }), SSE_PING_MS);
      const opened = Date.now();
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        unsub();
        unStatus();
        req.signal.removeEventListener("abort", cleanup);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
        log.info("sse.close", { game, who, ms: Date.now() - opened });
      };
      req.signal.addEventListener("abort", cleanup);
      log.info("sse.open", { game, who });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
