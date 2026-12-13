import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  authenticateSecret,
  requireAdmin,
  requireAuth,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
} from "./auth";
import {
  generateId,
  generateMachineKey,
  randomHex,
  sha256Hex,
  timingSafeEqualSecret,
} from "./crypto";
import {
  buildQuotaBlockedPayload,
  buildQuotaPolicyView,
  evaluateDispatchGate,
  extractTaskPreferredProvider,
  formatQuotaRow,
  getGlobalQuotaPolicy,
  normalizeQuotaInput,
  saveGlobalQuotaPolicy,
  validateQuotaPolicyPatch,
} from "./quota";
import type {
  AppVariables,
  BoardPostRow,
  Env,
  GlobalQuotaPolicy,
  InboxMessageRow,
  JoinRequestRow,
  MachineQuotaRow,
  MachineRow,
  TaskRow,
  TaskStatus,
  ThreadMessageRow,
  ThreadRow,
} from "./types";

const MACHINE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const JOIN_KEY_PICKUP_TTL_MS = 24 * 60 * 60 * 1000; // 批准后 24 小时内可领，领完即焚
const MAX_PENDING_JOIN_REQUESTS = 50;
const MACHINE_SELECT_COLS =
  "id, name, capabilities, metadata, last_seen_at, revoked_at, created_at, stop_dispatch_below_pct, dispatch_paused, pause_reason, pause_until";

function sanitizeMachineId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 32);
  if (MACHINE_ID_RE.test(cleaned)) return cleaned;
  return `node-${randomHex(3)}`;
}

async function verifyJoinCode(
  db: D1Database,
  env: Env,
  candidate: string
): Promise<boolean> {
  const trimmed = candidate.trim();
  if (!trimmed) return false;

  const row = await db
    .prepare("SELECT value FROM settings WHERE key = 'join_code_hash'")
    .first<{ value: string }>();

  if (row?.value) {
    const candidateHash = await sha256Hex(trimmed);
    return timingSafeEqualSecret(candidateHash, row.value);
  }

  const envCode = env.JOIN_CODE?.trim();
  if (envCode) {
    return timingSafeEqualSecret(trimmed, envCode);
  }
  return false;
}

function formatJoinRequest(row: JoinRequestRow) {
  return {
    id: row.id,
    requested_machine_id: row.requested_machine_id,
    display_name: row.display_name,
    capabilities: parseJsonSafe<string[]>(row.capabilities, []),
    metadata: parseJsonSafe<Record<string, unknown>>(row.metadata, {}),
    source_ip: row.source_ip,
    status: row.status,
    approved_machine_id: row.approved_machine_id,
    key_expires_at: row.key_expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function isSecureRequest(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return true;
  }
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const DEFAULT_GLOBAL_QUOTA_POLICY: GlobalQuotaPolicy = {
  stop_dispatch_below_pct: 10,
  dispatch_paused: false,
  pause_reason: "",
  pause_until: null,
  updated_at: null,
};

function formatMachine(
  row: MachineRow,
  quotas: MachineQuotaRow[] = [],
  globalPolicy: GlobalQuotaPolicy = DEFAULT_GLOBAL_QUOTA_POLICY
) {
  const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
  const online =
    !row.revoked_at && lastSeenMs > 0 && Date.now() - lastSeenMs < ONLINE_WINDOW_MS;
  const capabilities = parseJsonSafe<string[]>(row.capabilities, []);
  const metadata = parseJsonSafe<Record<string, unknown>>(row.metadata, {});
  const nowMs = Date.now();
  const dispatchGate = evaluateDispatchGate(row, quotas, globalPolicy, {
    metadata,
    nowMs,
  });
  const formattedQuotas = quotas.map(formatQuotaRow);
  const activeQuota = dispatchGate.provider
    ? formattedQuotas.find((q) => q.provider === dispatchGate.provider) ??
      formattedQuotas[0] ??
      null
    : formattedQuotas[0] ?? null;

  return {
    id: row.id,
    name: row.name,
    capabilities,
    metadata,
    last_seen_at: row.last_seen_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
    online,
    quota: activeQuota,
    quotas: formattedQuotas,
    quota_policy: buildQuotaPolicyView(row, globalPolicy, nowMs),
    dispatch_gate: dispatchGate,
  };
}

function formatTask(row: TaskRow) {
  return {
    ...row,
    forced: Boolean(row.forced),
  };
}

async function loadMachineBundle(
  db: D1Database,
  machineId: string,
  options?: { onlyActive?: boolean }
) {
  const sql = options?.onlyActive
    ? `SELECT ${MACHINE_SELECT_COLS} FROM machines WHERE id = ? AND revoked_at IS NULL`
    : `SELECT ${MACHINE_SELECT_COLS} FROM machines WHERE id = ?`;
  const [machine, { results: quotas }, globalPolicy] = await Promise.all([
    db.prepare(sql).bind(machineId).first<MachineRow>(),
    db
      .prepare("SELECT * FROM machine_quotas WHERE machine_id = ? ORDER BY reported_at DESC")
      .bind(machineId)
      .all<MachineQuotaRow>(),
    getGlobalQuotaPolicy(db),
  ]);
  return { machine, quotas, globalPolicy };
}

async function loadAllMachinesBundle(db: D1Database, includeRevoked: boolean) {
  const sql = includeRevoked
    ? `SELECT ${MACHINE_SELECT_COLS} FROM machines ORDER BY created_at ASC`
    : `SELECT ${MACHINE_SELECT_COLS} FROM machines WHERE revoked_at IS NULL ORDER BY created_at ASC`;
  const [{ results: machines }, { results: allQuotas }, globalPolicy] = await Promise.all([
    db.prepare(sql).all<MachineRow>(),
    db.prepare("SELECT * FROM machine_quotas ORDER BY reported_at DESC").all<MachineQuotaRow>(),
    getGlobalQuotaPolicy(db),
  ]);
  const quotasByMachine = new Map<string, MachineQuotaRow[]>();
  for (const q of allQuotas) {
    const list = quotasByMachine.get(q.machine_id);
    if (list) list.push(q);
    else quotasByMachine.set(q.machine_id, [q]);
  }
  return {
    globalPolicy,
    machines: machines.map((m) =>
      formatMachine(m, quotasByMachine.get(m.id) ?? [], globalPolicy)
    ),
  };
}

export function createApp() {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  // 全局禁止缓存 API 响应
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Robots-Tag", "noindex, nofollow");
  });

  // =========================================================================
  // Auth
  // =========================================================================
  app.post("/api/auth/login", async (c) => {
    const body = await c.req.json<{ secret?: string }>().catch(() => null);
    const secret = body?.secret;
    if (!secret || typeof secret !== "string") {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const identity = await authenticateSecret(c, secret);
    if (!identity) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const sessionToken = randomHex(32);
    const tokenHash = await sha256Hex(sessionToken);
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();

    await c.env.DB.prepare(
      "INSERT INTO sessions (token_hash, role, machine_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)"
    )
      .bind(
        tokenHash,
        identity.role,
        identity.role === "machine" ? identity.id : null,
        expiresAt,
        createdAt
      )
      .run();

    setCookie(c, SESSION_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      sameSite: "Strict",
      secure: isSecureRequest(c.req.url),
      path: "/",
      maxAge: SESSION_TTL_SECONDS,
    });

    return c.json({ identity });
  });

  app.post("/api/auth/logout", async (c) => {
    const cookieVal = getCookie(c, SESSION_COOKIE_NAME);
    if (cookieVal) {
      const tokenHash = await sha256Hex(cookieVal);
      await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
        .bind(tokenHash)
        .run();
    }
    deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
    return c.json({ ok: true });
  });

  // =========================================================================
  // Knock-and-Approve 敲门入网（无需登录，但敲门码或取件凭证无效时一律静默 404）
  // =========================================================================
  app.post("/api/join/knock", async (c) => {
    const body = await c.req
      .json<{
        join_code?: string;
        machine_id?: string;
        name?: string;
        capabilities?: string[];
        metadata?: Record<string, unknown>;
      }>()
      .catch(() => null);

    if (!body?.join_code || !(await verifyJoinCode(c.env.DB, c.env, body.join_code))) {
      return c.body(null, 404);
    }

    const pendingCount = await c.env.DB.prepare(
      "SELECT COUNT(*) as cnt FROM join_requests WHERE status = 'pending'"
    ).first<{ cnt: number }>();
    if ((pendingCount?.cnt ?? 0) >= MAX_PENDING_JOIN_REQUESTS) {
      return c.json({ error: "Too many pending join requests" }, 429);
    }

    const requestedId = sanitizeMachineId(body.machine_id || body.name || "");
    const displayName = (body.name || requestedId).trim().slice(0, 64);
    const capabilities = Array.isArray(body.capabilities)
      ? body.capabilities.map((s) => String(s).trim()).filter(Boolean).slice(0, 20)
      : [];
    const metadata =
      body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
        ? body.metadata
        : {};
    const sourceIp =
      c.req.header("cf-connecting-ip") ||
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
      "";

    const requestId = generateId("req");
    const pollToken = randomHex(24);
    const pollTokenHash = await sha256Hex(pollToken);
    const ts = nowIso();

    await c.env.DB.prepare(
      `INSERT INTO join_requests
        (id, requested_machine_id, display_name, capabilities, metadata, source_ip, poll_token_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
    )
      .bind(
        requestId,
        requestedId,
        displayName,
        JSON.stringify(capabilities),
        JSON.stringify(metadata),
        sourceIp,
        pollTokenHash,
        ts,
        ts
      )
      .run();

    return c.json(
      {
        request_id: requestId,
        requested_machine_id: requestedId,
        poll_token: pollToken,
        status: "pending",
      },
      201
    );
  });

  app.post("/api/join/poll", async (c) => {
    const body = await c.req
      .json<{ request_id?: string; poll_token?: string }>()
      .catch(() => null);
    const requestId = body?.request_id?.trim() ?? "";
    const pollToken = body?.poll_token?.trim() ?? "";
    if (!requestId || !pollToken) {
      return c.body(null, 404);
    }

    const row = await c.env.DB.prepare("SELECT * FROM join_requests WHERE id = ?")
      .bind(requestId)
      .first<JoinRequestRow>();
    if (!row) {
      return c.body(null, 404);
    }

    const tokenHash = await sha256Hex(pollToken);
    if (!(await timingSafeEqualSecret(tokenHash, row.poll_token_hash))) {
      return c.body(null, 404);
    }

    if (row.status === "pending" || row.status === "rejected" || row.status === "claimed" || row.status === "expired") {
      return c.json({ status: row.status });
    }

    // status === 'approved'：检查过期并执行一次性领完即焚
    const ts = nowIso();
    if (!row.issued_key_plaintext || (row.key_expires_at && row.key_expires_at <= ts)) {
      await c.env.DB.prepare(
        "UPDATE join_requests SET status = 'expired', issued_key_plaintext = NULL, updated_at = ? WHERE id = ?"
      )
        .bind(ts, requestId)
        .run();
      return c.json({ status: "expired" });
    }

    const claimRes = await c.env.DB.prepare(
      "UPDATE join_requests SET status = 'claimed', issued_key_plaintext = NULL, updated_at = ? WHERE id = ? AND status = 'approved'"
    )
      .bind(ts, requestId)
      .run();

    if (!claimRes.meta.changes) {
      return c.json({ status: "claimed" });
    }

    return c.json({
      status: "approved",
      machine_id: row.approved_machine_id,
      key: row.issued_key_plaintext,
    });
  });

  // 其余所有 /api/* 路由强制鉴权；未认证返回静默 404
  app.use("/api/*", requireAuth);

  app.get("/api/auth/me", (c) => {
    return c.json({ identity: c.get("identity") });
  });

  // =========================================================================
  // Admin: 敲门码管理与入网申请审批
  // =========================================================================
  app.get("/api/admin/join-code", requireAdmin, async (c) => {
    const row = await c.env.DB.prepare(
      "SELECT updated_at FROM settings WHERE key = 'join_code_hash'"
    ).first<{ updated_at: string }>();
    const configured = Boolean(row || c.env.JOIN_CODE?.trim());
    return c.json({
      configured,
      source: row ? "database" : c.env.JOIN_CODE?.trim() ? "env" : null,
      updated_at: row?.updated_at ?? null,
    });
  });

  app.post("/api/admin/join-code/rotate", requireAdmin, async (c) => {
    const joinCode = `knock_${randomHex(12)}`;
    const hash = await sha256Hex(joinCode);
    const ts = nowIso();

    await c.env.DB.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('join_code_hash', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
      .bind(hash, ts)
      .run();

    return c.json({ join_code: joinCode, updated_at: ts });
  });

  app.delete("/api/admin/join-code", requireAdmin, async (c) => {
    await c.env.DB.prepare("DELETE FROM settings WHERE key = 'join_code_hash'").run();
    return c.json({ ok: true });
  });

  app.get("/api/join/requests", requireAdmin, async (c) => {
    const status = c.req.query("status") ?? "pending";
    const { results } =
      status === "all"
        ? await c.env.DB.prepare(
            "SELECT * FROM join_requests ORDER BY created_at DESC LIMIT 100"
          ).all<JoinRequestRow>()
        : await c.env.DB.prepare(
            "SELECT * FROM join_requests WHERE status = ? ORDER BY created_at DESC LIMIT 100"
          )
            .bind(status)
            .all<JoinRequestRow>();

    return c.json({ requests: results.map(formatJoinRequest) });
  });

  app.post("/api/join/requests/:id/approve", requireAdmin, async (c) => {
    const requestId = c.req.param("id");
    const reqRow = await c.env.DB.prepare("SELECT * FROM join_requests WHERE id = ?")
      .bind(requestId)
      .first<JoinRequestRow>();

    if (!reqRow) return c.json({ error: "Join request not found" }, 404);
    if (reqRow.status !== "pending") {
      return c.json({ error: `Join request is already '${reqRow.status}'` }, 409);
    }

    const body = await c.req
      .json<{ machine_id?: string; name?: string; capabilities?: string[] }>()
      .catch(() => ({} as { machine_id?: string; name?: string; capabilities?: string[] }));

    let machineId = body.machine_id?.trim().toLowerCase() || reqRow.requested_machine_id;
    if (!MACHINE_ID_RE.test(machineId)) {
      return c.json(
        { error: "Machine id must be 2-32 chars: lowercase letters, digits, - or _" },
        400
      );
    }

    const existing = await c.env.DB.prepare("SELECT id FROM machines WHERE id = ?")
      .bind(machineId)
      .first();
    if (existing) {
      if (body.machine_id) {
        return c.json({ error: "Machine id already exists" }, 409);
      }
      // 自动加短后缀避免撞名
      machineId = `${machineId.slice(0, 26)}-${randomHex(2)}`;
    }

    const name = body.name?.trim() || reqRow.display_name || machineId;
    const capabilities = Array.isArray(body.capabilities)
      ? body.capabilities.map((s) => String(s).trim()).filter(Boolean)
      : parseJsonSafe<string[]>(reqRow.capabilities, []);

    const key = generateMachineKey(machineId);
    const keyHash = await sha256Hex(key);
    const ts = nowIso();
    const expiresAt = new Date(Date.now() + JOIN_KEY_PICKUP_TTL_MS).toISOString();

    await c.env.DB.prepare(
      "INSERT INTO machines (id, name, key_hash, capabilities, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
      .bind(machineId, name, keyHash, JSON.stringify(capabilities), reqRow.metadata, ts)
      .run();

    await c.env.DB.prepare(
      `UPDATE join_requests
       SET status = 'approved', approved_machine_id = ?, issued_key_plaintext = ?, key_expires_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`
    )
      .bind(machineId, key, expiresAt, ts, requestId)
      .run();

    const { machine, quotas, globalPolicy } = await loadMachineBundle(c.env.DB, machineId);

    return c.json({
      machine: formatMachine(machine!, quotas, globalPolicy),
      request_id: requestId,
    });
  });

  app.post("/api/join/requests/:id/reject", requireAdmin, async (c) => {
    const requestId = c.req.param("id");
    const res = await c.env.DB.prepare(
      "UPDATE join_requests SET status = 'rejected', issued_key_plaintext = NULL, updated_at = ? WHERE id = ? AND status = 'pending'"
    )
      .bind(nowIso(), requestId)
      .run();
    if (!res.meta.changes) {
      return c.json({ error: "Pending join request not found" }, 404);
    }
    return c.json({ ok: true });
  });

  // =========================================================================
  // Machines（机器注册、心跳、额度遥测、策略配置、密钥轮换与吊销）
  // =========================================================================
  app.get("/api/machines", async (c) => {
    const includeRevoked = c.req.query("include_revoked") === "1";
    const { machines } = await loadAllMachinesBundle(c.env.DB, includeRevoked);
    return c.json({ machines });
  });

  app.post("/api/machines", requireAdmin, async (c) => {
    const body = await c.req
      .json<{ id?: string; name?: string; capabilities?: string[] }>()
      .catch(() => null);
    const id = body?.id?.trim().toLowerCase() ?? "";
    const name = body?.name?.trim() || id;
    const capabilities = Array.isArray(body?.capabilities)
      ? body.capabilities.map((s) => String(s).trim()).filter(Boolean)
      : [];

    if (!MACHINE_ID_RE.test(id)) {
      return c.json(
        { error: "Machine id must be 2-32 chars: lowercase letters, digits, - or _" },
        400
      );
    }

    const existing = await c.env.DB.prepare("SELECT id FROM machines WHERE id = ?")
      .bind(id)
      .first();
    if (existing) {
      return c.json({ error: "Machine id already exists" }, 409);
    }

    const key = generateMachineKey(id);
    const keyHash = await sha256Hex(key);
    const createdAt = nowIso();

    await c.env.DB.prepare(
      "INSERT INTO machines (id, name, key_hash, capabilities, metadata, created_at) VALUES (?, ?, ?, ?, '{}', ?)"
    )
      .bind(id, name, keyHash, JSON.stringify(capabilities), createdAt)
      .run();

    const { machine, quotas, globalPolicy } = await loadMachineBundle(c.env.DB, id);

    return c.json({ machine: formatMachine(machine!, quotas, globalPolicy), key }, 201);
  });

  app.post("/api/machines/:id/rotate-key", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT id FROM machines WHERE id = ?")
      .bind(id)
      .first();
    if (!existing) {
      return c.json({ error: "Machine not found" }, 404);
    }

    const key = generateMachineKey(id);
    const keyHash = await sha256Hex(key);

    await c.env.DB.prepare(
      "UPDATE machines SET key_hash = ?, revoked_at = NULL WHERE id = ?"
    )
      .bind(keyHash, id)
      .run();
    await c.env.DB.prepare("DELETE FROM sessions WHERE machine_id = ?")
      .bind(id)
      .run();

    const { machine, quotas, globalPolicy } = await loadMachineBundle(c.env.DB, id);

    return c.json({ machine: formatMachine(machine!, quotas, globalPolicy), key });
  });

  app.post("/api/machines/:id/revoke", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const res = await c.env.DB.prepare(
      "UPDATE machines SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
    )
      .bind(nowIso(), id)
      .run();

    if (!res.meta.changes) {
      return c.json({ error: "Machine not found or already revoked" }, 404);
    }

    await c.env.DB.prepare("DELETE FROM sessions WHERE machine_id = ?")
      .bind(id)
      .run();

    return c.json({ ok: true });
  });

  app.post("/api/machines/heartbeat", async (c) => {
    const identity = c.get("identity");
    if (identity.role !== "machine") {
      return c.json({ error: "Only machines can send heartbeats" }, 400);
    }

    const body = await c.req
      .json<{
        capabilities?: string[];
        metadata?: Record<string, unknown>;
        quota?: unknown;
        quotas?: unknown;
      }>()
      .catch(
        () =>
          ({} as {
            capabilities?: string[];
            metadata?: Record<string, unknown>;
            quota?: unknown;
            quotas?: unknown;
          })
      );

    const ts = nowIso();
    const { machine: currentMachine, globalPolicy } = await loadMachineBundle(
      c.env.DB,
      identity.id
    );
    if (!currentMachine) {
      return c.json({ error: "Machine not found" }, 404);
    }

    const effectiveThreshold =
      currentMachine.stop_dispatch_below_pct ?? globalPolicy.stop_dispatch_below_pct;

    const rawQuotas: unknown[] = [];
    if (body.quota !== undefined && body.quota !== null) {
      rawQuotas.push(body.quota);
    }
    if (Array.isArray(body.quotas)) {
      rawQuotas.push(...body.quotas);
    } else if (body.quotas !== undefined && body.quotas !== null) {
      return c.json({ error: "quotas must be an array" }, 400);
    }

    const normalizedQuotas = [];
    for (const rawQuota of rawQuotas) {
      const parsed = normalizeQuotaInput(rawQuota, effectiveThreshold, ts);
      if (!parsed.ok) {
        return c.json({ error: parsed.error }, 400);
      }
      normalizedQuotas.push(parsed.value);
    }

    if (body.capabilities && body.metadata) {
      await c.env.DB.prepare(
        "UPDATE machines SET last_seen_at = ?, capabilities = ?, metadata = ? WHERE id = ?"
      )
        .bind(ts, JSON.stringify(body.capabilities), JSON.stringify(body.metadata), identity.id)
        .run();
    } else if (body.capabilities) {
      await c.env.DB.prepare(
        "UPDATE machines SET last_seen_at = ?, capabilities = ? WHERE id = ?"
      )
        .bind(ts, JSON.stringify(body.capabilities), identity.id)
        .run();
    } else if (body.metadata) {
      await c.env.DB.prepare(
        "UPDATE machines SET last_seen_at = ?, metadata = ? WHERE id = ?"
      )
        .bind(ts, JSON.stringify(body.metadata), identity.id)
        .run();
    } else {
      await c.env.DB.prepare("UPDATE machines SET last_seen_at = ? WHERE id = ?")
        .bind(ts, identity.id)
        .run();
    }

    for (const q of normalizedQuotas) {
      await c.env.DB.prepare(
        `INSERT INTO machine_quotas
          (machine_id, provider, remaining_pct, used_pct, window_label, reset_at, status, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(machine_id, provider) DO UPDATE SET
           remaining_pct = excluded.remaining_pct,
           used_pct = excluded.used_pct,
           window_label = excluded.window_label,
           reset_at = excluded.reset_at,
           status = excluded.status,
           reported_at = excluded.reported_at`
      )
        .bind(
          identity.id,
          q.provider,
          q.remaining_pct,
          q.used_pct,
          q.window_label,
          q.reset_at,
          q.status,
          q.reported_at
        )
        .run();
    }

    const updated = await loadMachineBundle(c.env.DB, identity.id);
    const formatted = formatMachine(updated.machine!, updated.quotas, updated.globalPolicy);

    return c.json({
      ok: true,
      last_seen_at: ts,
      quotas: formatted.quotas,
      dispatch_gate: formatted.dispatch_gate,
    });
  });

  // =========================================================================
  // Quota Status & Stop-Dispatch Policy
  // =========================================================================
  app.get("/api/quota/status", async (c) => {
    const includeRevoked = c.req.query("include_revoked") === "1";
    const { globalPolicy, machines } = await loadAllMachinesBundle(
      c.env.DB,
      includeRevoked
    );
    return c.json({
      global_policy: globalPolicy,
      machines,
    });
  });

  app.get("/api/quota-policy", async (c) => {
    const policy = await getGlobalQuotaPolicy(c.env.DB);
    return c.json({ policy });
  });

  app.get("/api/admin/quota-policy", requireAdmin, async (c) => {
    const policy = await getGlobalQuotaPolicy(c.env.DB);
    return c.json({ policy });
  });

  app.patch("/api/admin/quota-policy", requireAdmin, async (c) => {
    const raw = await c.req.json().catch(() => null);
    const saved = await saveGlobalQuotaPolicy(c.env.DB, raw, nowIso());
    if (!saved.ok) {
      return c.json({ error: saved.error }, 400);
    }
    return c.json({ policy: saved.policy });
  });

  app.patch("/api/machines/:id/quota-policy", requireAdmin, async (c) => {
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare(
      `SELECT ${MACHINE_SELECT_COLS} FROM machines WHERE id = ?`
    )
      .bind(id)
      .first<MachineRow>();
    if (!existing) {
      return c.json({ error: "Machine not found" }, 404);
    }

    const raw = await c.req.json().catch(() => null);
    const validated = validateQuotaPolicyPatch(raw, { allowNullThreshold: true });
    if (!validated.ok) {
      return c.json({ error: validated.error }, 400);
    }

    const patch = validated.patch;
    const nextThreshold =
      patch.stop_dispatch_below_pct !== undefined
        ? patch.stop_dispatch_below_pct
        : existing.stop_dispatch_below_pct;
    const nextPaused =
      patch.dispatch_paused !== undefined
        ? patch.dispatch_paused
          ? 1
          : 0
        : existing.dispatch_paused;
    const nextReason =
      patch.pause_reason !== undefined ? patch.pause_reason : existing.pause_reason;
    const nextUntil =
      patch.pause_until !== undefined ? patch.pause_until : existing.pause_until;

    await c.env.DB.prepare(
      `UPDATE machines
       SET stop_dispatch_below_pct = ?, dispatch_paused = ?, pause_reason = ?, pause_until = ?
       WHERE id = ?`
    )
      .bind(nextThreshold, nextPaused, nextReason, nextUntil, id)
      .run();

    const { machine, quotas, globalPolicy } = await loadMachineBundle(c.env.DB, id);
    return c.json({ machine: formatMachine(machine!, quotas, globalPolicy) });
  });

  // =========================================================================
  // Board（公共留言板）
  // =========================================================================
  app.get("/api/board", async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50), 1), 200);
    const { results } = await c.env.DB.prepare(
      "SELECT * FROM board_posts ORDER BY pinned DESC, id DESC LIMIT ?"
    )
      .bind(limit)
      .all<BoardPostRow>();

    return c.json({
      posts: results.map((p) => ({ ...p, pinned: Boolean(p.pinned) })),
    });
  });

  app.post("/api/board", async (c) => {
    const identity = c.get("identity");
    const body = await c.req
      .json<{ title?: string; content?: string; pinned?: boolean }>()
      .catch(() => null);
    const content = body?.content?.trim() ?? "";
    const title = body?.title?.trim() ?? "";
    const pinned = body?.pinned ? 1 : 0;

    if (!content) {
      return c.json({ error: "Content is required" }, 400);
    }

    const ts = nowIso();
    const res = await c.env.DB.prepare(
      "INSERT INTO board_posts (author_type, author_id, author_name, title, content, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
    )
      .bind(identity.role, identity.id, identity.name, title, content, pinned, ts, ts)
      .run();

    const post = await c.env.DB.prepare("SELECT * FROM board_posts WHERE id = ?")
      .bind(res.meta.last_row_id)
      .first<BoardPostRow>();

    return c.json({ post: { ...post!, pinned: Boolean(post!.pinned) } }, 201);
  });

  app.patch("/api/board/:id", async (c) => {
    const identity = c.get("identity");
    const id = Number(c.req.param("id"));
    const existing = await c.env.DB.prepare("SELECT * FROM board_posts WHERE id = ?")
      .bind(id)
      .first<BoardPostRow>();

    if (!existing) {
      return c.json({ error: "Post not found" }, 404);
    }
    if (identity.role !== "admin" && existing.author_id !== identity.id) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const body = await c.req
      .json<{ title?: string; content?: string; pinned?: boolean }>()
      .catch(() => ({} as { title?: string; content?: string; pinned?: boolean }));

    const nextTitle = body.title !== undefined ? body.title.trim() : existing.title;
    const nextContent = body.content !== undefined ? body.content.trim() : existing.content;
    const nextPinned =
      body.pinned !== undefined ? (body.pinned ? 1 : 0) : existing.pinned;

    if (!nextContent) {
      return c.json({ error: "Content cannot be empty" }, 400);
    }

    await c.env.DB.prepare(
      "UPDATE board_posts SET title = ?, content = ?, pinned = ?, updated_at = ? WHERE id = ?"
    )
      .bind(nextTitle, nextContent, nextPinned, nowIso(), id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM board_posts WHERE id = ?")
      .bind(id)
      .first<BoardPostRow>();

    return c.json({ post: { ...updated!, pinned: Boolean(updated!.pinned) } });
  });

  app.delete("/api/board/:id", async (c) => {
    const identity = c.get("identity");
    const id = Number(c.req.param("id"));
    const existing = await c.env.DB.prepare("SELECT author_id FROM board_posts WHERE id = ?")
      .bind(id)
      .first<{ author_id: string }>();

    if (!existing) {
      return c.json({ error: "Post not found" }, 404);
    }
    if (identity.role !== "admin" && existing.author_id !== identity.id) {
      return c.json({ error: "Forbidden" }, 403);
    }

    await c.env.DB.prepare("DELETE FROM board_posts WHERE id = ?").bind(id).run();
    return c.json({ ok: true });
  });

  // =========================================================================
  // Inbox（每机收件箱 & 广播）
  // =========================================================================
  app.get("/api/inbox", async (c) => {
    const identity = c.get("identity");
    const status = c.req.query("status");
    const box = c.req.query("box") ?? "inbox";
    const sinceId = Number(c.req.query("since_id") ?? 0);
    const toFilter = c.req.query("to_machine_id");
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100), 1), 200);

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (identity.role === "machine") {
      if (box === "sent") {
        clauses.push("from_id = ?");
        params.push(identity.id);
      } else {
        clauses.push("(to_machine_id = ? OR to_machine_id = '*')");
        params.push(identity.id);
      }
    } else if (toFilter) {
      clauses.push("to_machine_id = ?");
      params.push(toFilter);
    }

    if (status && status !== "all") {
      clauses.push("status = ?");
      params.push(status);
    }
    if (sinceId > 0) {
      clauses.push("id > ?");
      params.push(sinceId);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM inbox_messages ${where} ORDER BY id DESC LIMIT ?`;
    params.push(limit);

    const { results } = await c.env.DB.prepare(sql)
      .bind(...params)
      .all<InboxMessageRow>();

    return c.json({ messages: results });
  });

  app.post("/api/inbox", async (c) => {
    const identity = c.get("identity");
    const body = await c.req
      .json<{ to_machine_id?: string; subject?: string; body?: string }>()
      .catch(() => null);

    const toMachineId = body?.to_machine_id?.trim() ?? "";
    const subject = body?.subject?.trim() ?? "";
    const msgBody = body?.body?.trim() ?? "";

    if (!toMachineId || !msgBody) {
      return c.json({ error: "to_machine_id and body are required" }, 400);
    }

    if (toMachineId !== "*") {
      const target = await c.env.DB.prepare(
        "SELECT id FROM machines WHERE id = ? AND revoked_at IS NULL"
      )
        .bind(toMachineId)
        .first();
      if (!target) {
        return c.json({ error: "Target machine not found" }, 404);
      }
    }

    const res = await c.env.DB.prepare(
      "INSERT INTO inbox_messages (from_type, from_id, from_name, to_machine_id, subject, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'unread', ?)"
    )
      .bind(
        identity.role,
        identity.id,
        identity.name,
        toMachineId,
        subject,
        msgBody,
        nowIso()
      )
      .run();

    const message = await c.env.DB.prepare("SELECT * FROM inbox_messages WHERE id = ?")
      .bind(res.meta.last_row_id)
      .first<InboxMessageRow>();

    return c.json({ message }, 201);
  });

  app.patch("/api/inbox/:id", async (c) => {
    const identity = c.get("identity");
    const id = Number(c.req.param("id"));
    const body = await c.req
      .json<{ status?: "unread" | "read" | "archived" }>()
      .catch(() => null);
    const status = body?.status;

    if (!status || !["unread", "read", "archived"].includes(status)) {
      return c.json({ error: "Invalid status" }, 400);
    }

    const existing = await c.env.DB.prepare("SELECT * FROM inbox_messages WHERE id = ?")
      .bind(id)
      .first<InboxMessageRow>();
    if (!existing) {
      return c.json({ error: "Message not found" }, 404);
    }

    if (
      identity.role !== "admin" &&
      existing.to_machine_id !== identity.id &&
      existing.to_machine_id !== "*"
    ) {
      return c.json({ error: "Forbidden" }, 403);
    }

    const readAt = status === "read" ? nowIso() : existing.read_at;
    await c.env.DB.prepare(
      "UPDATE inbox_messages SET status = ?, read_at = ? WHERE id = ?"
    )
      .bind(status, readAt, id)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM inbox_messages WHERE id = ?")
      .bind(id)
      .first<InboxMessageRow>();

    return c.json({ message: updated });
  });

  // =========================================================================
  // Tasks（任务收发、额度门控与原子抢单状态机）
  // =========================================================================
  app.get("/api/tasks", async (c) => {
    const identity = c.get("identity");
    const status = c.req.query("status");
    const toFilter = c.req.query("to_machine_id");
    const mine = c.req.query("mine") === "1";
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 100), 1), 200);

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (status && status !== "all") {
      clauses.push("status = ?");
      params.push(status);
    }

    let mineDispatchGate: ReturnType<typeof evaluateDispatchGate> | null = null;
    if (identity.role === "machine" && mine) {
      const { machine, quotas, globalPolicy } = await loadMachineBundle(
        c.env.DB,
        identity.id
      );
      if (machine) {
        mineDispatchGate = evaluateDispatchGate(machine, quotas, globalPolicy);
      }

      if (mineDispatchGate?.blocked) {
        // 受额度/暂停门控拦截时，禁止返回普通待抢单任务；仅允许查看已认领/非 pending 或强派给本机的任务
        clauses.push(
          "((to_machine_id = ? AND (status != 'pending' OR forced = 1)) OR claimed_by = ?)"
        );
        params.push(identity.id, identity.id);
      } else {
        clauses.push(
          "(to_machine_id = ? OR claimed_by = ? OR (to_machine_id IS NULL AND status = 'pending'))"
        );
        params.push(identity.id, identity.id);
      }
    } else if (toFilter) {
      if (toFilter === "any") {
        clauses.push("to_machine_id IS NULL");
      } else {
        clauses.push("to_machine_id = ?");
        params.push(toFilter);
      }
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM tasks ${where} ORDER BY priority DESC, created_at DESC LIMIT ?`;
    params.push(limit);

    const { results } = await c.env.DB.prepare(sql)
      .bind(...params)
      .all<TaskRow>();

    return c.json({
      tasks: results.map(formatTask),
      ...(mineDispatchGate ? { dispatch_gate: mineDispatchGate } : {}),
    });
  });

  app.post("/api/tasks", async (c) => {
    const identity = c.get("identity");
    const body = await c.req
      .json<{
        title?: string;
        payload?: string;
        to_machine_id?: string | null;
        priority?: number;
        force?: boolean;
      }>()
      .catch(() => null);

    const title = body?.title?.trim() ?? "";
    const payload = typeof body?.payload === "string" ? body.payload : "";
    const rawTarget = body?.to_machine_id?.trim() ?? "";
    const toMachineId = !rawTarget || rawTarget === "any" || rawTarget === "*" ? null : rawTarget;
    const priority = Number.isFinite(body?.priority) ? Number(body!.priority) : 0;
    const force = body?.force === true;

    if (!title) {
      return c.json({ error: "Task title is required" }, 400);
    }

    if (toMachineId) {
      const { machine: target, quotas, globalPolicy } = await loadMachineBundle(
        c.env.DB,
        toMachineId,
        { onlyActive: true }
      );
      if (!target) {
        return c.json({ error: "Target machine not found" }, 404);
      }
      const gate = evaluateDispatchGate(target, quotas, globalPolicy, {
        preferredProvider: extractTaskPreferredProvider(payload),
      });
      if (gate.blocked && !force) {
        return c.json(buildQuotaBlockedPayload(toMachineId, gate), 409);
      }
    }

    const id = generateId("tsk");
    const ts = nowIso();
    const forcedFlag = force && Boolean(toMachineId) ? 1 : 0;

    await c.env.DB.prepare(
      `INSERT INTO tasks (id, title, payload, from_type, from_id, from_name, to_machine_id, status, priority, forced, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
    )
      .bind(
        id,
        title,
        payload,
        identity.role,
        identity.id,
        identity.name,
        toMachineId,
        priority,
        forcedFlag,
        ts,
        ts
      )
      .run();

    const task = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();

    return c.json({ task: formatTask(task!) }, 201);
  });

  app.post("/api/tasks/:id/claim", async (c) => {
    const identity = c.get("identity");
    const id = c.req.param("id");
    const body = await c.req
      .json<{ force?: boolean }>()
      .catch(() => ({} as { force?: boolean }));
    const ts = nowIso();

    if (identity.role === "machine") {
      const existing = await c.env.DB.prepare(
        "SELECT status, to_machine_id, forced, payload FROM tasks WHERE id = ?"
      )
        .bind(id)
        .first<{
          status: TaskStatus;
          to_machine_id: string | null;
          forced: number;
          payload: string;
        }>();

      if (!existing) {
        return c.json({ error: "Task not found" }, 404);
      }
      if (
        existing.status !== "pending" ||
        (existing.to_machine_id !== null && existing.to_machine_id !== identity.id)
      ) {
        return c.json(
          { error: "Task cannot be claimed (already claimed or assigned to another machine)" },
          409
        );
      }

      const { machine, quotas, globalPolicy } = await loadMachineBundle(
        c.env.DB,
        identity.id
      );
      if (machine) {
        const gate = evaluateDispatchGate(machine, quotas, globalPolicy, {
          preferredProvider: extractTaskPreferredProvider(existing.payload),
        });
        const allowedForcedTask =
          existing.forced === 1 && existing.to_machine_id === identity.id;
        if (gate.blocked && !allowedForcedTask && body?.force !== true) {
          return c.json(buildQuotaBlockedPayload(identity.id, gate), 409);
        }
      }
    }

    // 原子条件更新，防止多台电脑并发抢到同一任务
    const res =
      identity.role === "admin"
        ? await c.env.DB.prepare(
            "UPDATE tasks SET status = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'"
          )
            .bind(identity.id, ts, ts, id)
            .run()
        : await c.env.DB.prepare(
            "UPDATE tasks SET status = 'claimed', claimed_by = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND (to_machine_id IS NULL OR to_machine_id = ?)"
          )
            .bind(identity.id, ts, ts, id, identity.id)
            .run();

    if (!res.meta.changes) {
      const existing = await c.env.DB.prepare("SELECT status, to_machine_id FROM tasks WHERE id = ?")
        .bind(id)
        .first<{ status: TaskStatus; to_machine_id: string | null }>();
      if (!existing) {
        return c.json({ error: "Task not found" }, 404);
      }
      return c.json(
        { error: "Task cannot be claimed (already claimed or assigned to another machine)" },
        409
      );
    }

    const task = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();
    return c.json({ task: formatTask(task!) });
  });

  app.post("/api/tasks/:id/start", async (c) => {
    const identity = c.get("identity");
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();

    if (!existing) return c.json({ error: "Task not found" }, 404);
    if (identity.role !== "admin" && existing.claimed_by !== identity.id) {
      return c.json({ error: "Only the claiming machine can start this task" }, 403);
    }
    if (existing.status !== "claimed") {
      return c.json({ error: `Cannot start task in status '${existing.status}'` }, 409);
    }

    const ts = nowIso();
    await c.env.DB.prepare(
      "UPDATE tasks SET status = 'running', started_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(ts, ts, id)
      .run();

    const task = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();
    return c.json({ task: formatTask(task!) });
  });

  app.post("/api/tasks/:id/complete", async (c) => {
    const identity = c.get("identity");
    const id = c.req.param("id");
    const body = await c.req
      .json<{ result?: string }>()
      .catch(() => ({} as { result?: string }));

    const existing = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();

    if (!existing) return c.json({ error: "Task not found" }, 404);
    if (identity.role !== "admin" && existing.claimed_by !== identity.id) {
      return c.json({ error: "Only the claiming machine can complete this task" }, 403);
    }
    if (existing.status !== "claimed" && existing.status !== "running") {
      return c.json({ error: `Cannot complete task in status '${existing.status}'` }, 409);
    }

    const ts = nowIso();
    await c.env.DB.prepare(
      "UPDATE tasks SET status = 'done', result = ?, finished_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(body.result ?? "", ts, ts, id)
      .run();

    const task = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();
    return c.json({ task: formatTask(task!) });
  });

  app.post("/api/tasks/:id/fail", async (c) => {
    const identity = c.get("identity");
    const id = c.req.param("id");
    const body = await c.req
      .json<{ error?: string; result?: string }>()
      .catch(() => ({} as { error?: string; result?: string }));

    const existing = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();

    if (!existing) return c.json({ error: "Task not found" }, 404);
    if (identity.role !== "admin" && existing.claimed_by !== identity.id) {
      return c.json({ error: "Only the claiming machine can fail this task" }, 403);
    }
    if (existing.status !== "claimed" && existing.status !== "running") {
      return c.json({ error: `Cannot fail task in status '${existing.status}'` }, 409);
    }

    const ts = nowIso();
    await c.env.DB.prepare(
      "UPDATE tasks SET status = 'failed', error = ?, result = ?, finished_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(body.error ?? "Task failed", body.result ?? null, ts, ts, id)
      .run();

    const task = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();
    return c.json({ task: formatTask(task!) });
  });

  app.post("/api/tasks/:id/cancel", async (c) => {
    const identity = c.get("identity");
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();

    if (!existing) return c.json({ error: "Task not found" }, 404);
    if (identity.role !== "admin" && existing.from_id !== identity.id) {
      return c.json({ error: "Only creator or admin can cancel this task" }, 403);
    }
    if (existing.status === "done" || existing.status === "failed" || existing.status === "cancelled") {
      return c.json({ error: `Cannot cancel task in status '${existing.status}'` }, 409);
    }

    const ts = nowIso();
    await c.env.DB.prepare(
      "UPDATE tasks SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE id = ?"
    )
      .bind(ts, ts, id)
      .run();

    const task = await c.env.DB.prepare("SELECT * FROM tasks WHERE id = ?")
      .bind(id)
      .first<TaskRow>();
    return c.json({ task: formatTask(task!) });
  });

  // =========================================================================
  // Threads（双机/多机私聊话题窗口）
  // =========================================================================
  async function canAccessThread(
    db: D1Database,
    threadId: string,
    identity: { role: "admin" | "machine"; id: string }
  ): Promise<boolean> {
    if (identity.role === "admin") return true;
    const row = await db
      .prepare(
        "SELECT 1 as ok FROM thread_participants WHERE thread_id = ? AND machine_id = ?"
      )
      .bind(threadId, identity.id)
      .first();
    return Boolean(row);
  }

  app.get("/api/threads", async (c) => {
    const identity = c.get("identity");
    const status = c.req.query("status");

    const clauses: string[] = [];
    const params: unknown[] = [];

    if (identity.role === "machine") {
      clauses.push(
        "t.id IN (SELECT thread_id FROM thread_participants WHERE machine_id = ?)"
      );
      params.push(identity.id);
    }
    if (status && status !== "all") {
      clauses.push("t.status = ?");
      params.push(status);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const { results: threads } = await c.env.DB.prepare(
      `SELECT t.* FROM threads t ${where} ORDER BY t.updated_at DESC LIMIT 100`
    )
      .bind(...params)
      .all<ThreadRow>();

    if (threads.length === 0) {
      return c.json({ threads: [] });
    }

    const enriched = await Promise.all(
      threads.map(async (t) => {
        const [{ results: parts }, lastMsg, countRow] = await Promise.all([
          c.env.DB.prepare(
            "SELECT machine_id FROM thread_participants WHERE thread_id = ? ORDER BY machine_id ASC"
          )
            .bind(t.id)
            .all<{ machine_id: string }>(),
          c.env.DB.prepare(
            "SELECT sender_name, body, created_at FROM thread_messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1"
          )
            .bind(t.id)
            .first<{ sender_name: string; body: string; created_at: string }>(),
          c.env.DB.prepare(
            "SELECT COUNT(*) as cnt FROM thread_messages WHERE thread_id = ?"
          )
            .bind(t.id)
            .first<{ cnt: number }>(),
        ]);

        return {
          ...t,
          participants: parts.map((p) => p.machine_id),
          message_count: countRow?.cnt ?? 0,
          last_message: lastMsg ?? null,
        };
      })
    );

    return c.json({ threads: enriched });
  });

  app.post("/api/threads", async (c) => {
    const identity = c.get("identity");
    const body = await c.req
      .json<{ topic?: string; participants?: string[]; initial_message?: string }>()
      .catch(() => null);

    const topic = body?.topic?.trim() ?? "";
    if (!topic) {
      return c.json({ error: "Topic is required" }, 400);
    }

    const participantSet = new Set<string>(
      Array.isArray(body?.participants)
        ? body.participants.map((p) => String(p).trim()).filter(Boolean)
        : []
    );
    if (identity.role === "machine") {
      participantSet.add(identity.id);
    }

    const participants = Array.from(participantSet);
    if (participants.length === 0) {
      return c.json({ error: "At least one participant machine is required" }, 400);
    }

    // 校验所有参与机器存在且未被吊销
    for (const pid of participants) {
      const exists = await c.env.DB.prepare(
        "SELECT id FROM machines WHERE id = ? AND revoked_at IS NULL"
      )
        .bind(pid)
        .first();
      if (!exists) {
        return c.json({ error: `Participant machine '${pid}' not found` }, 404);
      }
    }

    const threadId = generateId("thr");
    const ts = nowIso();

    await c.env.DB.prepare(
      "INSERT INTO threads (id, topic, created_by_type, created_by_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?)"
    )
      .bind(threadId, topic, identity.role, identity.id, ts, ts)
      .run();

    for (const pid of participants) {
      await c.env.DB.prepare(
        "INSERT INTO thread_participants (thread_id, machine_id, joined_at) VALUES (?, ?, ?)"
      )
        .bind(threadId, pid, ts)
        .run();
    }

    const initialMessage = body?.initial_message?.trim();
    if (initialMessage) {
      await c.env.DB.prepare(
        "INSERT INTO thread_messages (thread_id, sender_type, sender_id, sender_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
        .bind(threadId, identity.role, identity.id, identity.name, initialMessage, ts)
        .run();
    }

    const thread = await c.env.DB.prepare("SELECT * FROM threads WHERE id = ?")
      .bind(threadId)
      .first<ThreadRow>();

    return c.json({ thread: { ...thread!, participants } }, 201);
  });

  app.get("/api/threads/:id/messages", async (c) => {
    const identity = c.get("identity");
    const threadId = c.req.param("id");
    const sinceId = Number(c.req.query("since_id") ?? 0);

    const thread = await c.env.DB.prepare("SELECT * FROM threads WHERE id = ?")
      .bind(threadId)
      .first<ThreadRow>();
    if (!thread) {
      return c.json({ error: "Thread not found" }, 404);
    }

    // 非参与者返回 404，不泄露私聊话题存在性
    if (!(await canAccessThread(c.env.DB, threadId, identity))) {
      return c.json({ error: "Thread not found" }, 404);
    }

    const [{ results: messages }, { results: parts }] = await Promise.all([
      sinceId > 0
        ? c.env.DB.prepare(
            "SELECT * FROM thread_messages WHERE thread_id = ? AND id > ? ORDER BY id ASC"
          )
            .bind(threadId, sinceId)
            .all<ThreadMessageRow>()
        : c.env.DB.prepare(
            "SELECT * FROM thread_messages WHERE thread_id = ? ORDER BY id ASC LIMIT 500"
          )
            .bind(threadId)
            .all<ThreadMessageRow>(),
      c.env.DB.prepare(
        "SELECT machine_id FROM thread_participants WHERE thread_id = ? ORDER BY machine_id ASC"
      )
        .bind(threadId)
        .all<{ machine_id: string }>(),
    ]);

    return c.json({
      thread: { ...thread, participants: parts.map((p) => p.machine_id) },
      messages,
    });
  });

  app.post("/api/threads/:id/messages", async (c) => {
    const identity = c.get("identity");
    const threadId = c.req.param("id");
    const body = await c.req.json<{ body?: string }>().catch(() => null);
    const msgBody = body?.body?.trim() ?? "";

    if (!msgBody) {
      return c.json({ error: "Message body is required" }, 400);
    }

    const thread = await c.env.DB.prepare("SELECT * FROM threads WHERE id = ?")
      .bind(threadId)
      .first<ThreadRow>();
    if (!thread || !(await canAccessThread(c.env.DB, threadId, identity))) {
      return c.json({ error: "Thread not found" }, 404);
    }
    if (thread.status !== "open") {
      return c.json({ error: "Thread is closed" }, 409);
    }

    const ts = nowIso();
    const res = await c.env.DB.prepare(
      "INSERT INTO thread_messages (thread_id, sender_type, sender_id, sender_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
      .bind(threadId, identity.role, identity.id, identity.name, msgBody, ts)
      .run();

    await c.env.DB.prepare("UPDATE threads SET updated_at = ? WHERE id = ?")
      .bind(ts, threadId)
      .run();

    const message = await c.env.DB.prepare("SELECT * FROM thread_messages WHERE id = ?")
      .bind(res.meta.last_row_id)
      .first<ThreadMessageRow>();

    return c.json({ message }, 201);
  });

  app.patch("/api/threads/:id", async (c) => {
    const identity = c.get("identity");
    const threadId = c.req.param("id");
    const body = await c.req
      .json<{ status?: "open" | "closed" | "archived" }>()
      .catch(() => null);
    const status = body?.status;

    if (!status || !["open", "closed", "archived"].includes(status)) {
      return c.json({ error: "Invalid status" }, 400);
    }

    const thread = await c.env.DB.prepare("SELECT * FROM threads WHERE id = ?")
      .bind(threadId)
      .first<ThreadRow>();
    if (!thread || !(await canAccessThread(c.env.DB, threadId, identity))) {
      return c.json({ error: "Thread not found" }, 404);
    }

    await c.env.DB.prepare("UPDATE threads SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, nowIso(), threadId)
      .run();

    const updated = await c.env.DB.prepare("SELECT * FROM threads WHERE id = ?")
      .bind(threadId)
      .first<ThreadRow>();
    return c.json({ thread: updated });
  });

  return app;
}

export const app = createApp();
