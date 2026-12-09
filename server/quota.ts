import type {
  DispatchGate,
  GlobalQuotaPolicy,
  MachineQuota,
  MachineQuotaRow,
  MachineRow,
  QuotaPolicy,
  QuotaStatus,
} from "./types";

export const DEFAULT_STOP_DISPATCH_BELOW_PCT = 10;
export const LOW_QUOTA_WARNING_PCT = 20;
export const GLOBAL_QUOTA_POLICY_SETTING_KEY = "quota_policy_global";

const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const QUOTA_STATUSES: readonly QuotaStatus[] = ["ok", "low", "exhausted"];

export interface NormalizedQuota {
  provider: string;
  remaining_pct: number | null;
  used_pct: number | null;
  window_label: string;
  reset_at: string | null;
  status: QuotaStatus;
  reported_at: string;
}

export interface QuotaPolicyPatchInput {
  stop_dispatch_below_pct?: number | null;
  dispatch_paused?: boolean;
  pause_reason?: string;
  pause_until?: string | null;
}

function roundPct(val: number): number {
  return Math.round(val * 100) / 100;
}

function parsePct(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return { ok: false, error: "Percentage must be a finite number between 0 and 100" };
  }
  return { ok: true, value: roundPct(num) };
}

function parseOptionalIsoDate(
  raw: unknown,
  fieldName: string
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined || raw === "") {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `${fieldName} must be an ISO timestamp string or null` };
  }
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) {
    return { ok: false, error: `${fieldName} is not a valid timestamp` };
  }
  return { ok: true, value: new Date(ms).toISOString() };
}

export function formatQuotaRow(row: MachineQuotaRow): MachineQuota {
  return {
    provider: row.provider,
    remaining_pct: row.remaining_pct,
    used_pct: row.used_pct,
    window_label: row.window_label,
    reset_at: row.reset_at,
    status: row.status,
    reported_at: row.reported_at,
  };
}

export async function getGlobalQuotaPolicy(db: D1Database): Promise<GlobalQuotaPolicy> {
  const row = await db
    .prepare("SELECT value, updated_at FROM settings WHERE key = ?")
    .bind(GLOBAL_QUOTA_POLICY_SETTING_KEY)
    .first<{ value: string; updated_at: string }>();

  const defaults: GlobalQuotaPolicy = {
    stop_dispatch_below_pct: DEFAULT_STOP_DISPATCH_BELOW_PCT,
    dispatch_paused: false,
    pause_reason: "",
    pause_until: null,
    updated_at: null,
  };

  if (!row?.value) return defaults;

  try {
    const parsed = JSON.parse(row.value) as Partial<GlobalQuotaPolicy>;
    const threshold =
      typeof parsed.stop_dispatch_below_pct === "number" &&
      Number.isFinite(parsed.stop_dispatch_below_pct) &&
      parsed.stop_dispatch_below_pct >= 0 &&
      parsed.stop_dispatch_below_pct <= 100
        ? roundPct(parsed.stop_dispatch_below_pct)
        : DEFAULT_STOP_DISPATCH_BELOW_PCT;

    return {
      stop_dispatch_below_pct: threshold,
      dispatch_paused: Boolean(parsed.dispatch_paused),
      pause_reason: typeof parsed.pause_reason === "string" ? parsed.pause_reason : "",
      pause_until: typeof parsed.pause_until === "string" ? parsed.pause_until : null,
      updated_at: row.updated_at ?? null,
    };
  } catch {
    return defaults;
  }
}

export function validateQuotaPolicyPatch(
  raw: unknown,
  options: { allowNullThreshold: boolean }
): { ok: true; patch: QuotaPolicyPatchInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const body = raw as Record<string, unknown>;
  const patch: QuotaPolicyPatchInput = {};

  if ("stop_dispatch_below_pct" in body) {
    if (body.stop_dispatch_below_pct === null) {
      patch.stop_dispatch_below_pct = options.allowNullThreshold
        ? null
        : DEFAULT_STOP_DISPATCH_BELOW_PCT;
    } else {
      const pct = parsePct(body.stop_dispatch_below_pct);
      if (!pct.ok) return pct;
      patch.stop_dispatch_below_pct = pct.value;
    }
  }

  if ("dispatch_paused" in body) {
    if (typeof body.dispatch_paused === "boolean") {
      patch.dispatch_paused = body.dispatch_paused;
    } else if (body.dispatch_paused === 0 || body.dispatch_paused === 1) {
      patch.dispatch_paused = body.dispatch_paused === 1;
    } else {
      return { ok: false, error: "dispatch_paused must be a boolean" };
    }
  }

  if ("pause_reason" in body) {
    if (body.pause_reason === null) {
      patch.pause_reason = "";
    } else if (typeof body.pause_reason === "string") {
      patch.pause_reason = body.pause_reason.trim().slice(0, 200);
    } else {
      return { ok: false, error: "pause_reason must be a string" };
    }
  }

  if ("pause_until" in body) {
    const parsedDate = parseOptionalIsoDate(body.pause_until, "pause_until");
    if (!parsedDate.ok) return parsedDate;
    patch.pause_until = parsedDate.value;
  }

  if (Object.keys(patch).length === 0) {
    return { ok: false, error: "No valid policy fields provided" };
  }

  return { ok: true, patch };
}

export async function saveGlobalQuotaPolicy(
  db: D1Database,
  raw: unknown,
  nowIso: string
): Promise<{ ok: true; policy: GlobalQuotaPolicy } | { ok: false; error: string }> {
  const validated = validateQuotaPolicyPatch(raw, { allowNullThreshold: false });
  if (!validated.ok) return validated;

  const current = await getGlobalQuotaPolicy(db);
  const patch = validated.patch;

  const next: GlobalQuotaPolicy = {
    stop_dispatch_below_pct:
      patch.stop_dispatch_below_pct !== undefined && patch.stop_dispatch_below_pct !== null
        ? patch.stop_dispatch_below_pct
        : current.stop_dispatch_below_pct,
    dispatch_paused:
      patch.dispatch_paused !== undefined ? patch.dispatch_paused : current.dispatch_paused,
    pause_reason:
      patch.pause_reason !== undefined ? patch.pause_reason : current.pause_reason,
    pause_until:
      patch.pause_until !== undefined ? patch.pause_until : current.pause_until,
    updated_at: nowIso,
  };

  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(
      GLOBAL_QUOTA_POLICY_SETTING_KEY,
      JSON.stringify({
        stop_dispatch_below_pct: next.stop_dispatch_below_pct,
        dispatch_paused: next.dispatch_paused,
        pause_reason: next.pause_reason,
        pause_until: next.pause_until,
      }),
      nowIso
    )
    .run();

  return { ok: true, policy: next };
}

export function normalizeQuotaInput(
  raw: unknown,
  effectiveStopBelowPct: number,
  fallbackNowIso: string
): { ok: true; value: NormalizedQuota } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Quota entry must be a JSON object" };
  }
  const input = raw as Record<string, unknown>;

  const rawProvider =
    typeof input.provider === "string" && input.provider.trim()
      ? input.provider.trim().toLowerCase()
      : "codex";
  if (!PROVIDER_RE.test(rawProvider)) {
    return { ok: false, error: "Invalid quota provider identifier" };
  }

  let remainingPct: number | null = null;
  let usedPct: number | null = null;

  if (input.remaining_pct !== undefined && input.remaining_pct !== null) {
    const parsed = parsePct(input.remaining_pct);
    if (!parsed.ok) return parsed;
    remainingPct = parsed.value;
  }

  if (input.used_pct !== undefined && input.used_pct !== null) {
    const parsed = parsePct(input.used_pct);
    if (!parsed.ok) return parsed;
    usedPct = parsed.value;
  }

  if (remainingPct !== null && usedPct === null) {
    usedPct = roundPct(100 - remainingPct);
  } else if (usedPct !== null && remainingPct === null) {
    remainingPct = roundPct(100 - usedPct);
  }

  let explicitStatus: QuotaStatus | null = null;
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    if (
      typeof input.status !== "string" ||
      !QUOTA_STATUSES.includes(input.status as QuotaStatus)
    ) {
      return { ok: false, error: "Quota status must be one of: ok, low, exhausted" };
    }
    explicitStatus = input.status as QuotaStatus;
  }

  if (remainingPct === null && usedPct === null) {
    if (explicitStatus === "exhausted") {
      remainingPct = 0;
      usedPct = 100;
    } else {
      return {
        ok: false,
        error: "Quota entry requires remaining_pct, used_pct, or status='exhausted'",
      };
    }
  }

  const windowLabel =
    typeof input.window_label === "string" ? input.window_label.trim().slice(0, 32) : "";

  const resetRes = parseOptionalIsoDate(input.reset_at, "reset_at");
  if (!resetRes.ok) return resetRes;

  const reportedRes = parseOptionalIsoDate(input.reported_at, "reported_at");
  if (!reportedRes.ok) return reportedRes;

  const status: QuotaStatus =
    explicitStatus ??
    (remainingPct !== null && remainingPct <= 0
      ? "exhausted"
      : remainingPct !== null &&
          remainingPct <= Math.max(effectiveStopBelowPct, LOW_QUOTA_WARNING_PCT)
        ? "low"
        : "ok");

  return {
    ok: true,
    value: {
      provider: rawProvider,
      remaining_pct: remainingPct,
      used_pct: usedPct,
      window_label: windowLabel,
      reset_at: resetRes.value,
      status,
      reported_at: reportedRes.value ?? fallbackNowIso,
    },
  };
}

export function extractTaskPreferredProvider(payload: string): string | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = parsed.provider ?? parsed.exec;
    if (typeof candidate === "string" && PROVIDER_RE.test(candidate.trim().toLowerCase())) {
      return candidate.trim().toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

export function selectRelevantQuota(
  quotas: MachineQuotaRow[],
  metadata: Record<string, unknown>,
  preferredProvider?: string | null
): MachineQuotaRow | null {
  if (quotas.length === 0) return null;

  if (preferredProvider) {
    const exact = quotas.find((q) => q.provider === preferredProvider);
    return exact ?? null;
  }

  const workerMeta = metadata.worker;
  if (workerMeta && typeof workerMeta === "object" && !Array.isArray(workerMeta)) {
    const metaObj = workerMeta as Record<string, unknown>;
    const activeExec = metaObj.exec ?? metaObj.default_engine;
    if (typeof activeExec === "string") {
      const activeMatch = quotas.find(
        (q) => q.provider === activeExec.trim().toLowerCase()
      );
      if (activeMatch) return activeMatch;
    }
  }

  // 若无明确指定，优先选择最紧张（已耗尽或剩余百分比最低）的配额快照
  const sorted = [...quotas].sort((a, b) => {
    const scoreA = a.status === "exhausted" ? -1 : (a.remaining_pct ?? 100);
    const scoreB = b.status === "exhausted" ? -1 : (b.remaining_pct ?? 100);
    if (scoreA !== scoreB) return scoreA - scoreB;
    return b.reported_at.localeCompare(a.reported_at);
  });
  return sorted[0] ?? null;
}

export function buildQuotaPolicyView(
  machine: MachineRow,
  globalPolicy: GlobalQuotaPolicy,
  nowMs = Date.now()
): QuotaPolicy {
  const override = machine.stop_dispatch_below_pct;
  const effectiveThreshold = override ?? globalPolicy.stop_dispatch_below_pct;
  const machineWindowActive =
    Boolean(machine.pause_until) && Date.parse(machine.pause_until!) > nowMs;
  const globalWindowActive =
    Boolean(globalPolicy.pause_until) && Date.parse(globalPolicy.pause_until!) > nowMs;

  return {
    stop_dispatch_below_pct: effectiveThreshold,
    stop_dispatch_below_pct_override: override,
    dispatch_paused: Boolean(machine.dispatch_paused),
    global_paused: globalPolicy.dispatch_paused,
    pause_reason: machine.pause_reason || globalPolicy.pause_reason || "",
    pause_until: machine.pause_until ?? globalPolicy.pause_until ?? null,
    window_paused: machineWindowActive || globalWindowActive,
  };
}

export function evaluateDispatchGate(
  machine: MachineRow,
  quotas: MachineQuotaRow[],
  globalPolicy: GlobalQuotaPolicy,
  options?: {
    metadata?: Record<string, unknown>;
    preferredProvider?: string | null;
    nowMs?: number;
  }
): DispatchGate {
  const nowMs = options?.nowMs ?? Date.now();
  const effectiveThreshold =
    machine.stop_dispatch_below_pct ?? globalPolicy.stop_dispatch_below_pct;
  let metadata = options?.metadata;
  if (!metadata) {
    try {
      metadata = JSON.parse(machine.metadata) as Record<string, unknown>;
    } catch {
      metadata = {};
    }
  }

  const relevantQuota = selectRelevantQuota(
    quotas,
    metadata,
    options?.preferredProvider
  );

  const machinePaused = Boolean(machine.dispatch_paused);
  const globalPaused = globalPolicy.dispatch_paused;
  const machineWindowMs = machine.pause_until ? Date.parse(machine.pause_until) : NaN;
  const globalWindowMs = globalPolicy.pause_until
    ? Date.parse(globalPolicy.pause_until)
    : NaN;
  const activePauseUntilMs = Math.max(
    Number.isFinite(machineWindowMs) && machineWindowMs > nowMs ? machineWindowMs : -1,
    Number.isFinite(globalWindowMs) && globalWindowMs > nowMs ? globalWindowMs : -1
  );
  const activePauseUntil =
    activePauseUntilMs > 0 ? new Date(activePauseUntilMs).toISOString() : null;
  const pauseReason = machine.pause_reason || globalPolicy.pause_reason || "";

  let blocked = false;
  let reason: DispatchGate["reason"] = null;
  let message: string | null = null;

  if (machinePaused || globalPaused) {
    blocked = true;
    reason = "paused";
    const scope = machinePaused ? `Machine '${machine.id}'` : "Global dispatch";
    message = pauseReason
      ? `${scope} dispatch is paused (${pauseReason})`
      : `${scope} dispatch is paused`;
  } else if (activePauseUntil) {
    blocked = true;
    reason = "pause_window";
    message = pauseReason
      ? `Machine '${machine.id}' dispatch paused until ${activePauseUntil} (${pauseReason})`
      : `Machine '${machine.id}' dispatch paused until ${activePauseUntil}`;
  } else if (relevantQuota) {
    if (relevantQuota.status === "exhausted") {
      blocked = true;
      reason = "exhausted";
      message = `Machine '${machine.id}' ${relevantQuota.provider} quota is exhausted${
        relevantQuota.reset_at ? ` (resets at ${relevantQuota.reset_at})` : ""
      }`;
    } else if (
      relevantQuota.remaining_pct !== null &&
      relevantQuota.remaining_pct <= effectiveThreshold
    ) {
      blocked = true;
      reason = "below_threshold";
      message = `Machine '${machine.id}' ${relevantQuota.provider} remaining quota ${relevantQuota.remaining_pct}% <= stop threshold ${effectiveThreshold}%${
        relevantQuota.reset_at ? ` (resets at ${relevantQuota.reset_at})` : ""
      }`;
    }
  }

  return {
    blocked,
    reason,
    message,
    effective_stop_below_pct: effectiveThreshold,
    provider: relevantQuota?.provider ?? null,
    remaining_pct: relevantQuota?.remaining_pct ?? null,
    used_pct: relevantQuota?.used_pct ?? null,
    status: relevantQuota?.status ?? null,
    reset_at: relevantQuota?.reset_at ?? null,
    dispatch_paused: machinePaused || globalPaused,
    pause_reason: pauseReason,
    pause_until: machine.pause_until ?? globalPolicy.pause_until ?? null,
  };
}

export function buildQuotaBlockedPayload(machineId: string, gate: DispatchGate) {
  return {
    error: gate.message ?? `Machine '${machineId}' dispatch blocked by quota policy`,
    code: "QUOTA_DISPATCH_BLOCKED",
    machine_id: machineId,
    reason: gate.reason,
    provider: gate.provider,
    remaining_pct: gate.remaining_pct,
    used_pct: gate.used_pct,
    status: gate.status,
    stop_dispatch_below_pct: gate.effective_stop_below_pct,
    dispatch_paused: gate.dispatch_paused,
    pause_reason: gate.pause_reason,
    pause_until: gate.pause_until,
    reset_at: gate.reset_at,
  };
}
