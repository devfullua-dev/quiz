import { NextResponse } from "next/server";
import { seeOther } from "@/lib/http";
import { log } from "@/lib/log";
import { SESSION_COOKIE, sessionCookieOptions, sessionFromRequest } from "@/lib/session";

export async function POST(req: Request): Promise<NextResponse> {
  const s = sessionFromRequest(req);
  if (s) log.info("auth.logout", { host: s.hostId, sid: s.sid });
  const isJson = (req.headers.get("accept") ?? "").includes("application/json");
  const res = isJson ? NextResponse.json({ ok: true }) : seeOther("/login");
  res.cookies.set(SESSION_COOKIE, "", { ...sessionCookieOptions(), maxAge: 0 });
  return res;
}
