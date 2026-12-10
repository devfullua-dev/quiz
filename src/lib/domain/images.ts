import { randomUUID } from "node:crypto";
import { db } from "../db";
import { log } from "../log";
import type { HostSession } from "../session";

/**
 * Question pictures live in PostgreSQL (bytea), so both app instances serve them without a
 * shared disk. Images are immutable (new upload = new id): copies of a quiz and game snapshots
 * can reference the same URL safely, and responses are cacheable forever.
 */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** Detect the real type from magic bytes (never trust the client-declared content type). */
export function sniffImage(b: Uint8Array): ImageMime | null {
  const at = (i: number) => b[i] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "image/png";
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return "image/gif";
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50) return "image/webp";
  return null;
}

export type UploadResult = { ok: true; url: string } | { ok: false; error: string };

export async function saveImage(s: HostSession, bytes: Uint8Array): Promise<UploadResult> {
  if (bytes.length === 0) return { ok: false, error: "Порожній файл" };
  if (bytes.length > MAX_IMAGE_BYTES) return { ok: false, error: "Картинка більша за 2 МБ" };
  const mime = sniffImage(bytes);
  if (!mime) return { ok: false, error: "Підтримуються PNG, JPEG, GIF, WebP" };
  const id = randomUUID();
  await db.write("images.insert", "INSERT INTO images (id, owner_id, mime, size, data) VALUES ($1, $2, $3, $4, $5)", [id, s.hostId, mime, bytes.length, Buffer.from(bytes)]);
  log.info("image.uploaded", { host: s.hostId, id, mime, size: bytes.length });
  return { ok: true, url: `/api/images/${id}` };
}

export async function loadImage(id: string): Promise<{ mime: string; data: Buffer } | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const rows = await db.read<{ mime: string; data: Buffer }>("images.get", "SELECT mime, data FROM images WHERE id = $1", [id]);
  return rows[0] ?? null;
}
