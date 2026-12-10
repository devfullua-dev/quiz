import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as login } from "../src/app/api/auth/login/route";
import { POST as logout } from "../src/app/api/auth/logout/route";
import { GET as me } from "../src/app/api/auth/me/route";
import { closePool } from "../src/lib/db";
import { gameAccess, quizAccess } from "../src/lib/domain/access";
import { decodeSession, encodeSession, readCookie, SESSION_COOKIE, SESSION_MAX_AGE_SEC, type HostSession } from "../src/lib/session";

const url = process.env.TEST_DATABASE_URL as string;
let c: Client;
let hosts: { id: number; slug: string; name: string }[] = [];

beforeAll(async () => {
  c = new Client({ connectionString: url });
  await c.connect();
  hosts = (await c.query<{ id: number; slug: string; name: string }>("SELECT id, slug, name FROM hosts ORDER BY id")).rows;
});
afterAll(async () => {
  await c.end();
  await closePool();
});

const A = (): HostSession => ({ hostId: hosts[0]?.id as number, name: hosts[0]?.name as string, sid: "sid-a" });
const B = (): HostSession => ({ hostId: hosts[1]?.id as number, name: hosts[1]?.name as string, sid: "sid-b" });

function jsonLogin(hostId: unknown): Request {
  return new Request("http://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ hostId }) });
}
function cookieFrom(res: Response): string | undefined {
  return readCookie(res.headers.get("set-cookie")?.split(";")[0], SESSION_COOKIE);
}

describe("session token", () => {
  it("round-trips a host session", () => {
    expect(decodeSession(encodeSession(A()))).toEqual(A());
  });

  it("rejects a token whose payload was changed to another host", () => {
    const token = encodeSession(A());
    const [, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...A(), hostId: B().hostId, iat: Math.floor(Date.now() / 1000) })).toString("base64url");
    expect(decodeSession(`${forged}.${sig}`)).toBeNull();
  });

  it("rejects a token signed with another secret, garbage and expired tokens", () => {
    const token = encodeSession(A());
    const old = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = "other-secret";
    try {
      expect(decodeSession(token)).toBeNull();
    } finally {
      process.env.SESSION_SECRET = old;
    }
    expect(decodeSession("garbage")).toBeNull();
    expect(decodeSession("a.b.c")).toBeNull();
    expect(decodeSession("")).toBeNull();
    const expired = encodeSession(A(), Date.now() - (SESSION_MAX_AGE_SEC + 10) * 1000);
    expect(decodeSession(expired)).toBeNull();
  });
});

describe("login / me / logout routes", () => {
  it("login with a seed host sets an HttpOnly, SameSite=Lax cookie for that host", async () => {
    const res = await login(jsonLogin(hosts[2]?.id));
    expect(res.status).toBe(200);
    const header = res.headers.get("set-cookie") ?? "";
    expect(header).toMatch(new RegExp(`^${SESSION_COOKIE}=`));
    expect(header.toLowerCase()).toContain("httponly");
    expect(header.toLowerCase()).toContain("samesite=lax");
    expect(header).toContain("Path=/");
    expect(decodeSession(cookieFrom(res))?.hostId).toBe(hosts[2]?.id);
  });

  it("rejects an unknown or malformed host id without setting a cookie", async () => {
    for (const bad of [999_999, "abc", null, -1]) {
      const res = await login(jsonLogin(bad));
      expect(res.status).toBe(400);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("form login redirects to the home page", async () => {
    const fd = new FormData();
    fd.set("hostId", String(hosts[0]?.id));
    const res = await login(new Request("http://localhost/api/auth/login", { method: "POST", body: fd }));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost/");
  });

  it("two hosts logged in at once each see only themselves; a new login gets a new session id", async () => {
    const [ra, rb, ra2] = await Promise.all([login(jsonLogin(hosts[0]?.id)), login(jsonLogin(hosts[1]?.id)), login(jsonLogin(hosts[0]?.id))]);
    const ca = cookieFrom(ra);
    const cb = cookieFrom(rb);
    const meA = await me(new Request("http://localhost/api/auth/me", { headers: { cookie: `${SESSION_COOKIE}=${ca}` } }));
    const meB = await me(new Request("http://localhost/api/auth/me", { headers: { cookie: `${SESSION_COOKIE}=${cb}` } }));
    expect(((await meA.json()) as { host: { id: number } }).host.id).toBe(hosts[0]?.id);
    expect(((await meB.json()) as { host: { id: number } }).host.id).toBe(hosts[1]?.id);
    expect(decodeSession(ca)?.sid).not.toBe(decodeSession(cookieFrom(ra2))?.sid);
  });

  it("me without a cookie or with a forged one is 401", async () => {
    expect((await me(new Request("http://localhost/api/auth/me"))).status).toBe(401);
    const forged = `${Buffer.from(JSON.stringify({ hostId: hosts[0]?.id, name: "x", sid: "x", iat: 0 })).toString("base64url")}.AAAA`;
    expect((await me(new Request("http://localhost/api/auth/me", { headers: { cookie: `${SESSION_COOKIE}=${forged}` } }))).status).toBe(401);
  });

  it("logout clears the cookie", async () => {
    const res = await logout(new Request("http://localhost/api/auth/logout", { method: "POST", headers: { accept: "application/json" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/i);
  });
});

describe("ownership isolation", () => {
  async function quizOf(hostId: number): Promise<number> {
    return (await c.query<{ id: number }>("SELECT id FROM quizzes WHERE owner_id = $1 LIMIT 1", [hostId])).rows[0]?.id as number;
  }
  async function gameOf(hostId: number): Promise<number> {
    return (await c.query<{ id: number }>("SELECT id FROM games WHERE host_id = $1 LIMIT 1", [hostId])).rows[0]?.id as number;
  }

  it("a host can read and edit only their own quizzes", async () => {
    const own = await quizOf(A().hostId);
    const foreign = await quizOf(B().hostId);
    expect(await quizAccess(A(), own, "write")).toBe("ok");
    expect(await quizAccess(A(), foreign, "write")).toBe("forbidden");
    expect(await quizAccess(A(), foreign, "read")).toBe("forbidden");
    expect(await quizAccess(null, own, "read")).toBe("forbidden");
    expect(await quizAccess(A(), 9_999_999, "read")).toBe("not_found");
  });

  it("public quizzes are readable by anyone and editable by no one", async () => {
    const pub = (await c.query<{ id: number }>("SELECT id FROM quizzes WHERE is_public LIMIT 1")).rows[0]?.id as number;
    expect(await quizAccess(A(), pub, "read")).toBe("ok");
    expect(await quizAccess(null, pub, "read")).toBe("ok");
    expect(await quizAccess(A(), pub, "write")).toBe("forbidden");
  });

  it("a host can open only their own games and reports", async () => {
    expect(await gameAccess(A(), await gameOf(A().hostId))).toBe("ok");
    expect(await gameAccess(A(), await gameOf(B().hostId))).toBe("forbidden");
    expect(await gameAccess(null, await gameOf(A().hostId))).toBe("forbidden");
  });
});
