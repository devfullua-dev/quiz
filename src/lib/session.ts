import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { config } from "./config";

/**
 * Host session: the host picks an account from the seed list (no passwords, per the spec).
 * The session is a stateless HMAC-SHA256-signed token in an HttpOnly cookie: it works on every
 * instance and while Redis is down, and cannot be forged or switched to another host without
 * the server secret. Every page / API that needs a host re-checks ownership on the server.
 */
export const SESSION_COOKIE = "quiz_host";
export const SESSION_MAX_AGE_SEC = 7 * 24 * 3600;

export interface HostSession {
  hostId: number;
  name: string;
  /** Random per-login id: lets logs tell two sessions of the same host apart. */
  sid: string;
}

interface Payload extends HostSession {
  iat: number;
}

function sign(payload: string): string {
  return createHmac("sha256", config.sessionSecret()).update(payload).digest("base64url");
}

export function newSessionId(): string {
  return randomBytes(9).toString("base64url");
}

export function encodeSession(s: HostSession, nowMs = Date.now()): string {
  const body: Payload = { hostId: s.hostId, name: s.name, sid: s.sid, iat: Math.floor(nowMs / 1000) };
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function isPayload(v: unknown): v is Payload {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return Number.isInteger(o.hostId) && typeof o.name === "string" && typeof o.sid === "string" && typeof o.iat === "number";
}

export function decodeSession(token: string | undefined | null, nowMs = Date.now()): HostSession | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts as [string, string];
  const expected = Buffer.from(sign(payload));
  const got = Buffer.from(sig);
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isPayload(parsed)) return null;
  if (nowMs / 1000 - parsed.iat > SESSION_MAX_AGE_SEC || parsed.iat - nowMs / 1000 > 60) return null;
  return { hostId: parsed.hostId, name: parsed.name, sid: parsed.sid };
}

/** Read a single cookie from a raw Cookie header (route handlers, tests, scripts). */
export function readCookie(header: string | null | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function sessionFromRequest(req: Request): HostSession | null {
  return decodeSession(readCookie(req.headers.get("cookie"), SESSION_COOKIE));
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
    secure: config.cookieSecure(),
  };
}
