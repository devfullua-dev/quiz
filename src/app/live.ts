"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Live updates for a page: a server-sent-events stream read with fetch (so a participant token
 * travels in the Authorization header, never in the URL), reconnecting with backoff — after an
 * instance dies the load balancer sends the reconnect to the other one.
 *
 * Signals only say "something changed"; the page then re-reads its state. Other events (the phone's
 * `question` push) go to `onEvent` as parsed JSON. Polling stays on as a
 * safety net: slow (10 s) while the stream is up and the server's bus reaches all instances,
 * fast (1 s) when the stream is down or the server reports bus "local" (Redis unavailable).
 */
export type BusMode = "redis" | "local";

export const FAST_POLL_MS = 1000;
export const SLOW_POLL_MS = 10_000;

export interface LiveState {
  connected: boolean;
  bus: BusMode | null;
  /** Polling interval the page should use right now. */
  pollMs: number;
}

export function useLive(
  url: string | null,
  headers: Record<string, string> | null,
  onChange: () => void | Promise<void>,
  onEvent?: (event: string, data: unknown) => void,
): LiveState {
  const [connected, setConnected] = useState(false);
  const [busMode, setBusMode] = useState<BusMode | null>(null);
  const cb = useRef(onChange);
  const ev = useRef(onEvent);
  useEffect(() => {
    cb.current = onChange;
    ev.current = onEvent;
  }, [onChange, onEvent]);
  const headerKey = JSON.stringify(headers ?? {});

  useEffect(() => {
    if (!url) return;
    const abort = new AbortController();
    const h = JSON.parse(headerKey) as Record<string, string>;
    let backoff = 1000;
    // a burst of signals (e.g. hundreds of answers) -> at most one re-read in flight plus one follow-up
    const fire = coalesce(async () => {
      await cb.current();
    });

    const handle = (event: string, data: string) => {
      let d: { bus?: BusMode } = {};
      try {
        d = JSON.parse(data) as { bus?: BusMode };
      } catch {
        /* comment or empty */
      }
      if (d.bus) setBusMode(d.bus);
      if (event === "hello") void fire(); // (re)connected: catch up on anything missed meanwhile
      else if (event === "change") void fire();
      else if (event !== "bus" && event !== "ping") ev.current?.(event, d);
    };

    (async () => {
      while (!abort.signal.aborted) {
        try {
          const res = await fetch(url, { headers: { ...h, accept: "text/event-stream" }, cache: "no-store", signal: abort.signal });
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          setConnected(true);
          backoff = 1000;
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let at: number;
            while ((at = buf.indexOf("\n\n")) >= 0) {
              const frame = buf.slice(0, at);
              buf = buf.slice(at + 2);
              let event = "message";
              const data: string[] = [];
              for (const line of frame.split("\n")) {
                if (line.startsWith("event:")) event = line.slice(6).trim();
                else if (line.startsWith("data:")) data.push(line.slice(5).trim());
              }
              if (data.length > 0) handle(event, data.join("\n"));
            }
          }
        } catch {
          /* network error, instance gone, 4xx/5xx: fall through to reconnect */
        }
        setConnected(false);
        if (abort.signal.aborted) return;
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 5000);
      }
    })();
    return () => abort.abort();
  }, [url, headerKey]);

  return { connected, bus: busMode, pollMs: connected && busMode === "redis" ? SLOW_POLL_MS : FAST_POLL_MS };
}

/** Wrap a loader so bursts of signals cause at most one request in flight plus one follow-up. */
export function coalesce(fn: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  const run = async (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await fn();
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  };
  return run;
}
