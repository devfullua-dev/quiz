import { NextResponse } from "next/server";
import { log } from "@/lib/log";
import { SESSION_COOKIE, sessionCookieOptions, sessionFromRequest } from "@/lib/session";

export async function POST(req: Request): Promise<NextResponse> {
  const s = sessionFromRequest(req);
  if (s) log.info("auth.logout", { host: s.hostId, sid: s.sid });
  const isJson = (req.headers.get("accept") ?? "").includes("application/json");
  const res = isJson ? NextResponse.json({ ok: true }) : NextResponse.redirect(new URL("/login", req.url), 303);
  res.cookies.set(SESSION_COOKIE, "", { ...sessionCookieOptions(), maxAge: 0 });
  return res;
}
