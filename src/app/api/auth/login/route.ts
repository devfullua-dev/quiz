import { NextResponse } from "next/server";
import { getHost } from "@/lib/domain/hosts";
import { log } from "@/lib/log";
import { encodeSession, newSessionId, SESSION_COOKIE, sessionCookieOptions } from "@/lib/session";

/**
 * Host login = picking an account from the seed list. Accepts a form post (redirects to "/")
 * or JSON `{ hostId }` (returns JSON; used by scripts and tests). Sets an HttpOnly cookie.
 */
export async function POST(req: Request): Promise<NextResponse> {
  const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
  let raw: unknown;
  try {
    raw = isJson ? ((await req.json()) as { hostId?: unknown }).hostId : (await req.formData()).get("hostId");
  } catch {
    raw = undefined;
  }
  const hostId = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : NaN;
  const host = Number.isSafeInteger(hostId) ? await getHost(hostId) : null;
  if (!host) {
    log.warn("auth.login_rejected", { hostId: String(raw ?? "") });
    if (isJson) return NextResponse.json({ error: "Невідомий ведучий" }, { status: 400 });
    return NextResponse.redirect(new URL("/login?error=1", req.url), 303);
  }
  const sid = newSessionId();
  const token = encodeSession({ hostId: host.id, name: host.name, sid });
  log.info("auth.login", { host: host.id, sid });
  const res = isJson ? NextResponse.json({ host: { id: host.id, name: host.name } }) : NextResponse.redirect(new URL("/", req.url), 303);
  res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions());
  return res;
}
