export interface Env {
  DB: D1Database;
  ADMIN_SECRET?: string;
}

export type AuthIdentity =
  | { role: "admin"; id: "admin"; name: "Admin" }
  | { role: "machine"; id: string; name: string };

export interface AppVariables {
  identity: AuthIdentity;
}

export interface MachineRow {
  id: string;
  name: string;
  capabilities: string;
  metadata: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  created_at: string;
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
