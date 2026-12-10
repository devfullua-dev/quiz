import { NetworkError, PLAY_ROUTES, type AnswerRequest, type AnswerResult, type JoinError, type JoinRequest, type JoinResult, type PlayerView, type PlayTransport } from "./contract";

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Real HTTP transport: hits the same endpoints as the phone page, through the load balancer.
 * Network failures and 502/503/504 (instance down behind the LB) become NetworkError so the bot
 * retries them; 4xx are protocol answers and are returned as-is.
 */
export class HttpTransport implements PlayTransport {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
    private readonly timeoutMs = 10_000,
  ) {}

  private async call(path: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await this.fetchFn(this.baseUrl + path, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (e) {
      throw new NetworkError(e instanceof Error ? e.message : String(e));
    }
    if (res.status === 502 || res.status === 503 || res.status === 504) throw new NetworkError(`HTTP ${res.status}`);
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  async join(req: JoinRequest): Promise<JoinResult> {
    const { status, body } = await this.call(PLAY_ROUTES.join, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    });
    if (status === 200) return { ok: true, ...(body as { playerId: number; token: string; name: string }) };
    const b = (body ?? {}) as { error?: JoinError; message?: string };
    if (status === 404 && !b.error) throw new Error(`Endpoint ${PLAY_ROUTES.join} не знайдено (HTTP 404)`);
    return { ok: false, error: b.error ?? "invalid", message: b.message };
  }

  async state(token: string): Promise<PlayerView> {
    const { status, body } = await this.call(PLAY_ROUTES.state, { method: "GET", headers: { authorization: `Bearer ${token}` } });
    if (status !== 200) throw new Error(`state: HTTP ${status}`);
    return body as PlayerView;
  }

  async answer(token: string, req: AnswerRequest): Promise<AnswerResult> {
    const { status, body } = await this.call(PLAY_ROUTES.answer, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(req),
    });
    if (status >= 500) throw new NetworkError(`HTTP ${status}`);
    return body as AnswerResult;
  }
}
