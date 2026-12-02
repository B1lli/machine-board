import { getCookie } from "hono/cookie";
import type { Context, MiddlewareHandler } from "hono";
import type { AppVariables, AuthIdentity, Env } from "./types";
import { sha256Hex, timingSafeEqualSecret } from "./crypto";

export const SESSION_COOKIE_NAME = "mb_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

export async function authenticateSecret(
  c: AppContext,
  secret: string
): Promise<AuthIdentity | null> {
  const trimmed = secret.trim();
  if (!trimmed) return null;

  const adminSecret = c.env.ADMIN_SECRET?.trim();
  if (adminSecret && (await timingSafeEqualSecret(trimmed, adminSecret))) {
    return { role: "admin", id: "admin", name: "Admin" };
  }

  const keyHash = await sha256Hex(trimmed);
  const machine = await c.env.DB.prepare(
    "SELECT id, name FROM machines WHERE key_hash = ? AND revoked_at IS NULL"
  )
    .bind(keyHash)
    .first<{ id: string; name: string }>();

  if (!machine) return null;
  return { role: "machine", id: machine.id, name: machine.name };
}

export async function resolveIdentity(c: AppContext): Promise<AuthIdentity | null> {
  const authHeader = c.req.header("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    const identity = await authenticateSecret(c, token);
    if (identity?.role === "machine") {
      // 顺便刷新在线时间
      await c.env.DB.prepare("UPDATE machines SET last_seen_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), identity.id)
        .run();
    }
    return identity;
  }

  const sessionCookie = getCookie(c, SESSION_COOKIE_NAME);
  if (!sessionCookie) return null;

  const tokenHash = await sha256Hex(sessionCookie);
  const nowIso = new Date().toISOString();
  const session = await c.env.DB.prepare(
    "SELECT role, machine_id FROM sessions WHERE token_hash = ? AND expires_at > ?"
  )
    .bind(tokenHash, nowIso)
    .first<{ role: "admin" | "machine"; machine_id: string | null }>();

  if (!session) return null;

  if (session.role === "admin") {
    return { role: "admin", id: "admin", name: "Admin" };
  }

  if (!session.machine_id) return null;
  const machine = await c.env.DB.prepare(
    "SELECT id, name FROM machines WHERE id = ? AND revoked_at IS NULL"
  )
    .bind(session.machine_id)
    .first<{ id: string; name: string }>();

  if (!machine) return null;
  return { role: "machine", id: machine.id, name: machine.name };
}

/**
 * 未认证请求统一返回空 404，避免公网扫描器探测到 API 存在。
 */
export const requireAuth: MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> = async (c, next) => {
  const identity = await resolveIdentity(c);
  if (!identity) {
    return c.body(null, 404);
  }
  c.set("identity", identity);
  await next();
};

export const requireAdmin: MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables;
}> = async (c, next) => {
  const identity = c.get("identity");
  if (identity.role !== "admin") {
    return c.json({ error: "Admin permission required" }, 403);
  }
  await next();
};
