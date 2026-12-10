import { nextStep } from "@/lib/domain/host";
import { hostStep } from "@/lib/host-route";

export function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return hostStep(req, ctx.params, (s, id, _p, now) => nextStep(s, id, now));
}
