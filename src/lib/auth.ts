import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { decodeSession, SESSION_COOKIE, type HostSession } from "./session";

/** Current host for Server Components / Server Actions (reads the HttpOnly cookie). */
export async function currentHost(): Promise<HostSession | null> {
  const jar = await cookies();
  return decodeSession(jar.get(SESSION_COOKIE)?.value);
}

/** Same, but sends an anonymous visitor to the host picker. */
export async function requireHost(): Promise<HostSession> {
  const s = await currentHost();
  if (!s) redirect("/login");
  return s;
}
