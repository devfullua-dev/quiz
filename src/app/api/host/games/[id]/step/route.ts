import { hostStep as runStep, type HostStep } from "@/lib/domain/host";
import { error, readJson } from "@/lib/http";
import { hostStep } from "@/lib/host-route";

const STEPS: readonly HostStep[] = ["start", "pause", "resume", "close", "next", "finish"];

/** { step } — one step of the game's state machine; refused unless allowed in the current phase. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const body = (await readJson(req)) as { step?: unknown } | undefined;
  const step = STEPS.find((x) => x === body?.step);
  if (!step) return error(400, "Невідомий крок");
  return hostStep(req, ctx.params, (s, id, _p, now, c) => runStep(s, id, step, now, c));
}
