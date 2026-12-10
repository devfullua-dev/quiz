import { NextResponse } from "next/server";
import { sessionFromRequest } from "@/lib/session";

export function GET(req: Request): NextResponse {
  const s = sessionFromRequest(req);
  if (!s) return NextResponse.json({ error: "Потрібен вхід ведучого" }, { status: 401 });
  return NextResponse.json({ host: { id: s.hostId, name: s.name } });
}
