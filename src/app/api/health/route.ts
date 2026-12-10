import { NextResponse } from "next/server";
import { bus } from "@/lib/bus";
import { config } from "@/lib/config";
import { pool } from "@/lib/db";
import { redisPing } from "@/lib/redis";

export const dynamic = "force-dynamic";

/** Liveness + dependency status. Not routed through slow storage: it must answer fast. */
export async function GET(): Promise<NextResponse> {
  let dbOk = false;
  try {
    await pool().query("SELECT 1");
    dbOk = true;
  } catch {
    dbOk = false;
  }
  const body = { ok: dbOk, instance: config.instanceId(), db: dbOk, redis: await redisPing(), bus: bus().status() };
  return NextResponse.json(body, { status: dbOk ? 200 : 503 });
}
