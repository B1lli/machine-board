export type AuthIdentity =
  | { role: "admin"; id: "admin"; name: "Admin" }
  | { role: "machine"; id: string; name: string };

export type QuotaStatus = "ok" | "low" | "exhausted";

export interface MachineQuota {
  provider: string;
  remaining_pct: number | null;
  used_pct: number | null;
  window_label: string;
  reset_at: string | null;
  status: QuotaStatus;
  reported_at: string;
}

export interface GlobalQuotaPolicy {
  stop_dispatch_below_pct: number;
  dispatch_paused: boolean;
  pause_reason: string;
  pause_until: string | null;
  updated_at: string | null;
}

export interface QuotaPolicy {
  stop_dispatch_below_pct: number;
  stop_dispatch_below_pct_override: number | null;
  dispatch_paused: boolean;
  global_paused: boolean;
  pause_reason: string;
  pause_until: string | null;
  window_paused: boolean;
}

export type DispatchBlockReason =
  | "paused"
  | "pause_window"
  | "exhausted"
  | "below_threshold";

export interface DispatchGate {
  blocked: boolean;
  reason: DispatchBlockReason | null;
  message: string | null;
  effective_stop_below_pct: number;
  provider: string | null;
  remaining_pct: number | null;
  used_pct: number | null;
  status: QuotaStatus | null;
  reset_at: string | null;
  dispatch_paused: boolean;
  pause_reason: string;
  pause_until: string | null;
}

export interface Machine {
  id: string;
  name: string;
  capabilities: string[];
  metadata: Record<string, unknown>;
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
  online: boolean;
  quota: MachineQuota | null;
  quotas: MachineQuota[];
  quota_policy: QuotaPolicy;
  dispatch_gate: DispatchGate;
}

export interface BoardPost {
  id: number;
  author_type: "admin" | "machine";
  author_id: string;
  author_name: string;
  title: string;
  content: string;
  pinned: boolean;
  created_at: string;
  updated_at: string;
}

export interface InboxMessage {
  id: number;
  from_type: "admin" | "machine";
  from_id: string;
  from_name: string;
  to_machine_id: string;
  subject: string;
  body: string;
  status: "unread" | "read" | "archived";
  created_at: string;
  read_at: string | null;
}

export type TaskStatus =
  | "pending"
  | "claimed"
  | "running"
  | "done"
  | "failed"
  | "cancelled";

export interface TaskItem {
  id: string;
  title: string;
  payload: string;
  from_type: "admin" | "machine";
  from_id: string;
  from_name: string;
  to_machine_id: string | null;
  claimed_by: string | null;
  status: TaskStatus;
  priority: number;
  forced?: boolean;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface ThreadSummary {
  id: string;
  topic: string;
  created_by_type: "admin" | "machine";
  created_by_id: string;
  status: "open" | "closed" | "archived";
  created_at: string;
  updated_at: string;
  participants: string[];
  message_count: number;
  last_message: { sender_name: string; body: string; created_at: string } | null;
}

export interface ThreadMessage {
  id: number;
  thread_id: string;
  sender_type: "admin" | "machine";
  sender_id: string;
  sender_name: string;
  body: string;
  created_at: string;
}

export interface JoinRequest {
  id: string;
  requested_machine_id: string;
  display_name: string;
  capabilities: string[];
  metadata: Record<string, unknown>;
  source_ip: string;
  status: "pending" | "approved" | "rejected" | "claimed" | "expired";
  approved_machine_id: string | null;
  key_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JoinCodeStatus {
  configured: boolean;
  source: "database" | "env" | null;
  updated_at: string | null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    let data: Record<string, unknown> | undefined;
    try {
      data = (await res.json()) as Record<string, unknown>;
      if (typeof data?.error === "string" && data.error) {
        message = data.error;
      }
    } catch {
      // ignore empty body (e.g. silent 404)
    }
    const err = new Error(message) as Error & {
      status?: number;
      code?: string;
      data?: Record<string, unknown>;
    };
    err.status = res.status;
    if (typeof data?.code === "string") err.code = data.code;
    err.data = data;
    throw err;
  }

  return (await res.json()) as T;
}

export const api = {
  login: (secret: string) =>
    request<{ identity: AuthIdentity }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ secret }),
    }),
  logout: () => request<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  me: () => request<{ identity: AuthIdentity }>("/api/auth/me"),

  listMachines: (includeRevoked = false) =>
    request<{ machines: Machine[] }>(
      `/api/machines${includeRevoked ? "?include_revoked=1" : ""}`
    ),
  createMachine: (data: { id: string; name: string; capabilities: string[] }) =>
    request<{ machine: Machine; key: string }>("/api/machines", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  rotateMachineKey: (id: string) =>
    request<{ machine: Machine; key: string }>(`/api/machines/${id}/rotate-key`, {
      method: "POST",
    }),
  revokeMachine: (id: string) =>
    request<{ ok: boolean }>(`/api/machines/${id}/revoke`, { method: "POST" }),

  getGlobalQuotaPolicy: () =>
    request<{ policy: GlobalQuotaPolicy }>("/api/quota-policy"),
  updateGlobalQuotaPolicy: (data: {
    stop_dispatch_below_pct?: number;
    dispatch_paused?: boolean;
    pause_reason?: string;
    pause_until?: string | null;
  }) =>
    request<{ policy: GlobalQuotaPolicy }>("/api/admin/quota-policy", {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  updateMachineQuotaPolicy: (
    id: string,
    data: {
      stop_dispatch_below_pct?: number | null;
      dispatch_paused?: boolean;
      pause_reason?: string;
      pause_until?: string | null;
    }
  ) =>
    request<{ machine: Machine }>(`/api/machines/${id}/quota-policy`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),

  listBoard: () => request<{ posts: BoardPost[] }>("/api/board"),
  createBoardPost: (data: { title: string; content: string; pinned: boolean }) =>
    request<{ post: BoardPost }>("/api/board", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateBoardPost: (
    id: number,
    data: { title?: string; content?: string; pinned?: boolean }
  ) =>
    request<{ post: BoardPost }>(`/api/board/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteBoardPost: (id: number) =>
    request<{ ok: boolean }>(`/api/board/${id}`, { method: "DELETE" }),

  listInbox: (status = "all") =>
    request<{ messages: InboxMessage[] }>(
      `/api/inbox?status=${encodeURIComponent(status)}`
    ),
  sendInbox: (data: { to_machine_id: string; subject: string; body: string }) =>
    request<{ message: InboxMessage }>("/api/inbox", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateInboxStatus: (id: number, status: "unread" | "read" | "archived") =>
    request<{ message: InboxMessage }>(`/api/inbox/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),

  listTasks: (status = "all") =>
    request<{ tasks: TaskItem[] }>(`/api/tasks?status=${encodeURIComponent(status)}`),
  createTask: (data: {
    title: string;
    payload: string;
    to_machine_id: string | null;
    priority: number;
    force?: boolean;
  }) =>
    request<{ task: TaskItem }>("/api/tasks", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  claimTask: (id: string) =>
    request<{ task: TaskItem }>(`/api/tasks/${id}/claim`, { method: "POST" }),
  startTask: (id: string) =>
    request<{ task: TaskItem }>(`/api/tasks/${id}/start`, { method: "POST" }),
  completeTask: (id: string, result: string) =>
    request<{ task: TaskItem }>(`/api/tasks/${id}/complete`, {
      method: "POST",
      body: JSON.stringify({ result }),
    }),
  failTask: (id: string, error: string) =>
    request<{ task: TaskItem }>(`/api/tasks/${id}/fail`, {
      method: "POST",
      body: JSON.stringify({ error }),
    }),
  cancelTask: (id: string) =>
    request<{ task: TaskItem }>(`/api/tasks/${id}/cancel`, { method: "POST" }),

  listThreads: () => request<{ threads: ThreadSummary[] }>("/api/threads"),
  createThread: (data: {
    topic: string;
    participants: string[];
    initial_message?: string;
  }) =>
    request<{ thread: ThreadSummary }>("/api/threads", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  getThreadMessages: (id: string) =>
    request<{ thread: ThreadSummary; messages: ThreadMessage[] }>(
      `/api/threads/${id}/messages`
    ),
  sendThreadMessage: (id: string, body: string) =>
    request<{ message: ThreadMessage }>(`/api/threads/${id}/messages`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }),
  updateThreadStatus: (id: string, status: "open" | "closed" | "archived") =>
    request<{ thread: ThreadSummary }>(`/api/threads/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }),

  getJoinCodeStatus: () => request<JoinCodeStatus>("/api/admin/join-code"),
  rotateJoinCode: () =>
    request<{ join_code: string; updated_at: string }>("/api/admin/join-code/rotate", {
      method: "POST",
    }),
  disableJoinCode: () =>
    request<{ ok: boolean }>("/api/admin/join-code", { method: "DELETE" }),
  listJoinRequests: (status = "pending") =>
    request<{ requests: JoinRequest[] }>(
      `/api/join/requests?status=${encodeURIComponent(status)}`
    ),
  approveJoinRequest: (id: string, data?: { machine_id?: string; name?: string }) =>
    request<{ machine: Machine; request_id: string }>(`/api/join/requests/${id}/approve`, {
      method: "POST",
      body: JSON.stringify(data ?? {}),
    }),
  rejectJoinRequest: (id: string) =>
    request<{ ok: boolean }>(`/api/join/requests/${id}/reject`, { method: "POST" }),
};
