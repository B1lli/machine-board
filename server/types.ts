export interface Env {
  DB: D1Database;
  ADMIN_SECRET?: string;
  JOIN_CODE?: string;
}

export type AuthIdentity =
  | { role: "admin"; id: "admin"; name: "Admin" }
  | { role: "machine"; id: string; name: string };

export interface AppVariables {
  identity: AuthIdentity;
}

export type QuotaStatus = "ok" | "low" | "exhausted";

export interface MachineRow {
  id: string;
  name: string;
  capabilities: string;
  metadata: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
  stop_dispatch_below_pct: number | null;
  dispatch_paused: number;
  pause_reason: string;
  pause_until: string | null;
}

export interface MachineQuotaRow {
  machine_id: string;
  provider: string;
  remaining_pct: number | null;
  used_pct: number | null;
  window_label: string;
  reset_at: string | null;
  status: QuotaStatus;
  reported_at: string;
}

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

export interface BoardPostRow {
  id: number;
  author_type: "admin" | "machine";
  author_id: string;
  author_name: string;
  title: string;
  content: string;
  pinned: number;
  created_at: string;
  updated_at: string;
}

export interface InboxMessageRow {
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

export interface TaskRow {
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
  forced: number;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
}

export interface ThreadRow {
  id: string;
  topic: string;
  created_by_type: "admin" | "machine";
  created_by_id: string;
  status: "open" | "closed" | "archived";
  created_at: string;
  updated_at: string;
}

export interface ThreadMessageRow {
  id: number;
  thread_id: string;
  sender_type: "admin" | "machine";
  sender_id: string;
  sender_name: string;
  body: string;
  created_at: string;
}

export type JoinRequestStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "claimed"
  | "expired";

export interface JoinRequestRow {
  id: string;
  requested_machine_id: string;
  display_name: string;
  capabilities: string;
  metadata: string;
  source_ip: string;
  poll_token_hash: string;
  status: JoinRequestStatus;
  approved_machine_id: string | null;
  issued_key_plaintext: string | null;
  key_expires_at: string | null;
  created_at: string;
  updated_at: string;
}
