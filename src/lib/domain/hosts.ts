import { db } from "../db";

export interface Host {
  id: number;
  slug: string;
  name: string;
}

export async function listHosts(): Promise<Host[]> {
  return db.read<Host>("hosts.list", "SELECT id, slug, name FROM hosts ORDER BY id");
}

export async function getHost(id: number): Promise<Host | null> {
  const rows = await db.read<Host>("hosts.get", "SELECT id, slug, name FROM hosts WHERE id = $1", [id]);
  return rows[0] ?? null;
}
