import { takeControl } from "@/lib/domain/host";
import { hostStep } from "@/lib/host-route";

/** "Керувати звідси": this console takes the controller lease from another device. */
export function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return hostStep(req, ctx.params, (s, id, _p, now, c) => takeControl(s, id, c, now));
}
