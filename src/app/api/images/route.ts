import { NextResponse } from "next/server";
import { MAX_IMAGE_BYTES, saveImage } from "@/lib/domain/images";
import { error, json, requireHostApi } from "@/lib/http";

/** Upload a question picture (multipart field "file"). Returns { url }. */
export async function POST(req: Request): Promise<NextResponse> {
  const s = requireHostApi(req);
  if (s instanceof NextResponse) return s;
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_IMAGE_BYTES + 64 * 1024) return error(413, "Картинка більша за 2 МБ");
  let file: FormDataEntryValue | null;
  try {
    file = (await req.formData()).get("file");
  } catch {
    return error(400, "Очікується multipart/form-data з полем file");
  }
  if (!(file instanceof Blob)) return error(400, "Немає файлу");
  const r = await saveImage(s, new Uint8Array(await file.arrayBuffer()));
  return r.ok ? json({ url: r.url }, 201) : error(400, r.error);
}
