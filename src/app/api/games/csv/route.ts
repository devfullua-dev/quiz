import { NextResponse } from "next/server";
import { csvResponse } from "@/lib/csv-response";
import { hostAnswersCsv } from "@/lib/domain/report";
import { error, requireHostApi } from "@/lib/http";

export const dynamic = "force-dynamic";

const DAY_MS = 86_400_000;

/** "YYYY-MM-DD" -> midnight UTC (ms), or null. */
function day(v: string | null): number | null {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const ms = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD (both days included, UTC): every answer in that period across
 * ALL games of the signed-in host, historical ones included. Streamed from a cursor on the
 * separate export pool, so the file starts at once and neither memory nor the games' connections
 * grow with its size.
 */
export async function GET(req: Request): Promise<Response> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const url = new URL(req.url, "http://local");
  const from = day(url.searchParams.get("from"));
  const to = day(url.searchParams.get("to"));
  if (from === null || to === null) return error(400, "Вкажіть період: from і to у форматі РРРР-ММ-ДД");
  if (to < from) return error(400, "Кінець періоду раніше за початок");
  const name = `answers-${url.searchParams.get("from")}-${url.searchParams.get("to")}.csv`;
  return csvResponse(hostAnswersCsv(s.hostId, from, to + DAY_MS), name, { host: s.hostId, from, to });
}
