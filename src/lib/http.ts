import { NextResponse } from "next/server";
import { sessionFromRequest, type HostSession } from "./session";

export function json<T>(body: T, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

/**
 * 303 redirect with a RELATIVE Location. Behind the load balancer `req.url` holds the internal
 * address of the instance (http://0.0.0.0:3000), so absolute URLs built from it would leak it.
 */
export function seeOther(path: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { location: path } });
}

export function error(status: number, message: string, extra: Record<string, unknown> = {}): NextResponse {
  return json({ error: message, ...extra }, status);
}

/** Host session from the HttpOnly cookie, or a 401 response. */
export function requireHostApi(req: Request): HostSession | NextResponse {
  return sessionFromRequest(req) ?? error(401, "Потрібен вхід ведучого");
}

/** Parse a positive integer route/body id. */
export function intId(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,9}$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

/** Optional idempotency key for create / copy (hidden form field or JSON). */
export function createKey(v: unknown): string | null {
  return typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null;
}
