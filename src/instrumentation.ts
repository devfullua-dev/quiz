/** Runs once when a server instance starts (not during the build): connect the live bus, start the background timers. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { bus } = await import("./lib/bus");
  bus(); // connect the live bus now, not on the first request
  if (process.env.WORKER === "off") return;
  const { startWorker } = await import("./lib/worker");
  startWorker();
}
