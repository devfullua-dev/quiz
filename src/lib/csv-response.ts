import { log } from "./log";

/**
 * Streams CSV chunks as they are produced: the download starts with the first batch, memory stays
 * constant, and a client that goes away closes the cursor behind the generator.
 */
export function csvResponse(chunks: AsyncGenerator<string, void, void>, filename: string, logCtx: Record<string, unknown>): Response {
  const it = chunks[Symbol.asyncIterator]();
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await it.next();
        if (done) controller.close();
        else controller.enqueue(enc.encode(value));
      } catch (e) {
        log.warn("report.csv_failed", { ...logCtx, error: e instanceof Error ? e.message : String(e) });
        controller.error(e);
      }
    },
    async cancel() {
      await it.return(undefined);
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
