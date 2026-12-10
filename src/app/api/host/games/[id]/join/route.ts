import { setJoinOpen } from "@/lib/domain/host";
import { readJson } from "@/lib/http";
import { hostStep } from "@/lib/host-route";

/** { open: boolean } — open or close joining. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const body = (await readJson(req)) as { open?: unknown } | undefined;
  return hostStep(req, ctx.params, (s, id, _p, now, c) => setJoinOpen(s, id, body?.open === true, now, c));
}
