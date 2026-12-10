import { kickPlayer } from "@/lib/domain/host";
import { intId } from "@/lib/http";
import { hostStep } from "@/lib/host-route";

export function POST(req: Request, ctx: { params: Promise<{ id: string; pid: string }> }) {
  return hostStep(req, ctx.params, (s, id, p) => kickPlayer(s, id, intId(p.pid) ?? 0));
}
