import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Gauge,
  Inbox,
  KeyRound,
  ListTodo,
  Lock,
  LogOut,
  MessageSquare,
  Pause,
  Pin,
  PinOff,
  Play,
  Plus,
  RefreshCw,
  Send,
  Server,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  api,
  type AuthIdentity,
  type BoardPost,
  type GlobalQuotaPolicy,
  type InboxMessage,
  type JoinCodeStatus,
  type JoinRequest,
  type Machine,
  type QuotaStatus,
  type TaskItem,
  type TaskStatus,
  type ThreadMessage,
  type ThreadSummary,
} from "./api";

type TabId = "board" | "inbox" | "tasks" | "threads" | "machines";

function formatTime(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const STATUS_STYLE: Record<TaskStatus, string> = {
  pending: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  claimed: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  running: "bg-indigo-500/15 text-indigo-300 border-indigo-500/30",
  done: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  failed: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  cancelled: "bg-zinc-500/15 text-zinc-400 border-zinc-600/40",
};

export function App() {
  const [identity, setIdentity] = useState<AuthIdentity | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [secretInput, setSecretInput] = useState("");
  const [authError, setAuthError] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);

  const [tab, setTab] = useState<TabId>("board");
  const [machines, setMachines] = useState<Machine[]>([]);
  const [globalQuotaPolicy, setGlobalQuotaPolicy] = useState<GlobalQuotaPolicy | null>(null);
  const [posts, setPosts] = useState<BoardPost[]>([]);
  const [inbox, setInbox] = useState<InboxMessage[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [joinRequests, setJoinRequests] = useState<JoinRequest[]>([]);
  const [joinCodeStatus, setJoinCodeStatus] = useState<JoinCodeStatus | null>(null);
  const [loadingData, setLoadingData] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

  const refreshAll = useCallback(async () => {
    setLoadingData(true);
    try {
      const [mRes, qpRes, bRes, iRes, tRes, thRes] = await Promise.all([
        api.listMachines(true),
        api.getGlobalQuotaPolicy(),
        api.listBoard(),
        api.listInbox("all"),
        api.listTasks("all"),
        api.listThreads(),
      ]);
      setMachines(mRes.machines);
      setGlobalQuotaPolicy(qpRes.policy);
      setPosts(bRes.posts);
      setInbox(iRes.messages);
      setTasks(tRes.tasks);
      setThreads(thRes.threads);
      if (identity?.role === "admin") {
        const [jrRes, jcRes] = await Promise.all([
          api.listJoinRequests("pending"),
          api.getJoinCodeStatus(),
        ]);
        setJoinRequests(jrRes.requests);
        setJoinCodeStatus(jcRes);
      }
    } catch (err) {
      const e = err as Error & { status?: number };
      if (e.status === 404 || e.status === 401) {
        setIdentity(null);
      } else {
        notify(`加载失败: ${e.message}`);
      }
    } finally {
      setLoadingData(false);
    }
  }, [identity?.role, notify]);

  useEffect(() => {
    api
      .me()
      .then((res) => setIdentity(res.identity))
      .catch(() => setIdentity(null))
      .finally(() => setCheckingAuth(false));
  }, []);

  useEffect(() => {
    if (identity) {
      refreshAll();
    }
  }, [identity, refreshAll]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError("");
    setLoggingIn(true);
    try {
      const res = await api.login(secretInput);
      setIdentity(res.identity);
      setSecretInput("");
    } catch {
      setAuthError("密钥无效，请检查后重试");
    } finally {
      setLoggingIn(false);
    }
  }

  async function handleLogout() {
    await api.logout().catch(() => {});
    setIdentity(null);
  }

  if (checkingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center text-zinc-400 text-sm">
        正在验证会话...
      </div>
    );
  }

  if (!identity) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4 bg-zinc-950">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm rounded-2xl border border-zinc-800 bg-zinc-900/70 p-6 shadow-xl space-y-4"
        >
          <div className="flex items-center gap-2.5 text-zinc-100">
            <div className="p-2 rounded-lg bg-zinc-800 border border-zinc-700">
              <Lock className="w-4 h-4 text-emerald-400" />
            </div>
            <div>
              <h1 className="text-base font-semibold">Machine Board</h1>
              <p className="text-xs text-zinc-400">输入管理员密钥或单机密钥进入</p>
            </div>
          </div>

          <input
            type="password"
            value={secretInput}
            onChange={(e) => setSecretInput(e.target.value)}
            placeholder="ADMIN_SECRET 或 mb_xxx_..."
            autoFocus
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
          />

          {authError && <p className="text-xs text-rose-400">{authError}</p>}

          <button
            type="submit"
            disabled={loggingIn || !secretInput.trim()}
            className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-4 py-2 text-sm font-medium text-white transition"
          >
            {loggingIn ? "验证中..." : "解锁进入"}
          </button>
        </form>
      </div>
    );
  }

  const unreadCount = inbox.filter((m) => m.status === "unread").length;
  const activeTaskCount = tasks.filter(
    (t) => t.status === "pending" || t.status === "claimed" || t.status === "running"
  ).length;
  const activeMachines = machines.filter((m) => !m.revoked_at);

  return (
    <div className="min-h-screen flex flex-col bg-zinc-950 text-zinc-100">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-zinc-800 bg-zinc-950/90 backdrop-blur">
        <div className="max-w-6xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="font-semibold tracking-tight text-zinc-100">
              Machine Board
            </span>
            <span className="text-xs px-2 py-0.5 rounded-full border border-zinc-700 bg-zinc-900 text-zinc-300 font-mono truncate">
              {identity.role === "admin" ? "admin" : `${identity.name} (${identity.id})`}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={refreshAll}
              disabled={loadingData}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-300"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loadingData ? "animate-spin" : ""}`} />
              刷新
            </button>
            <button
              onClick={handleLogout}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-400 hover:text-zinc-200"
            >
              <LogOut className="w-3.5 h-3.5" />
              退出
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="max-w-6xl mx-auto px-4 flex gap-1 overflow-x-auto pb-2">
          {(
            [
              { id: "board", label: "留言板", icon: Pin, badge: posts.length },
              { id: "inbox", label: "收件箱", icon: Inbox, badge: unreadCount },
              { id: "tasks", label: "任务中心", icon: ListTodo, badge: activeTaskCount },
              { id: "threads", label: "私聊话题", icon: MessageSquare, badge: threads.length },
              { id: "machines", label: "机器与密钥", icon: Server, badge: activeMachines.length, alertBadge: joinRequests.length },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            const alertCount = "alertBadge" in item ? item.alertBadge : 0;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition ${
                  active
                    ? "bg-zinc-100 text-zinc-950"
                    : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {item.label}
                {item.badge > 0 && (
                  <span
                    className={`ml-0.5 px-1.5 py-0.2 rounded-full text-[10px] ${
                      active ? "bg-zinc-900 text-zinc-100" : "bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
                {alertCount > 0 && (
                  <span className="ml-0.5 px-1.5 py-0.2 rounded-full text-[10px] bg-amber-500 text-zinc-950 font-semibold">
                    {alertCount} 待审
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 py-5">
        {tab === "board" && (
          <BoardPanel
            posts={posts}
            identity={identity}
            onChanged={refreshAll}
            notify={notify}
          />
        )}
        {tab === "inbox" && (
          <InboxPanel
            messages={inbox}
            machines={activeMachines}
            onChanged={refreshAll}
            notify={notify}
          />
        )}
        {tab === "tasks" && (
          <TasksPanel
            tasks={tasks}
            machines={activeMachines}
            identity={identity}
            onChanged={refreshAll}
            notify={notify}
          />
        )}
        {tab === "threads" && (
          <ThreadsPanel
            threads={threads}
            machines={activeMachines}
            identity={identity}
            onChanged={refreshAll}
            notify={notify}
          />
        )}
        {tab === "machines" && (
          <MachinesPanel
            machines={machines}
            globalQuotaPolicy={globalQuotaPolicy}
            joinRequests={joinRequests}
            joinCodeStatus={joinCodeStatus}
            identity={identity}
            onChanged={refreshAll}
            notify={notify}
          />
        )}
      </main>

      {toast && (
        <div className="fixed bottom-4 right-4 z-50 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs text-zinc-100 shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}

/* ============================================================================
 * 1. Board Panel
 * ========================================================================== */
function BoardPanel({
  posts,
  identity,
  onChanged,
  notify,
}: {
  posts: BoardPost[];
  identity: AuthIdentity;
  onChanged: () => void;
  notify: (m: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [pinned, setPinned] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!content.trim()) return;
    setSubmitting(true);
    try {
      await api.createBoardPost({ title, content, pinned });
      setTitle("");
      setContent("");
      setPinned(false);
      notify("已发布到留言板");
      onChanged();
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <form
        onSubmit={submit}
        className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3"
      >
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="标题（可选）"
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
        />
        <textarea
          rows={3}
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="写一条全机可见的留言、备忘或交接说明..."
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
        />
        <div className="flex items-center justify-between">
          <label className="inline-flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
            <input
              type="checkbox"
              checked={pinned}
              onChange={(e) => setPinned(e.target.checked)}
              className="rounded border-zinc-700 bg-zinc-900"
            />
            置顶留言
          </label>
          <button
            type="submit"
            disabled={submitting || !content.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white"
          >
            <Send className="w-3.5 h-3.5" />
            发布
          </button>
        </div>
      </form>

      <div className="space-y-3">
        {posts.length === 0 && (
          <p className="text-center text-sm text-zinc-500 py-10">暂无留言</p>
        )}
        {posts.map((p) => {
          const canEdit = identity.role === "admin" || identity.id === p.author_id;
          return (
            <article
              key={p.id}
              className={`rounded-xl border p-4 space-y-2 ${
                p.pinned
                  ? "border-amber-500/40 bg-amber-500/5"
                  : "border-zinc-800 bg-zinc-900/40"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    {p.pinned && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-medium">
                        置顶
                      </span>
                    )}
                    {p.title && <h3 className="font-medium text-sm">{p.title}</h3>}
                  </div>
                  <p className="text-xs text-zinc-400 font-mono">
                    {p.author_name} ({p.author_id}) · {formatTime(p.created_at)}
                  </p>
                </div>
                {canEdit && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() =>
                        api
                          .updateBoardPost(p.id, { pinned: !p.pinned })
                          .then(onChanged)
                          .catch((e) => notify(e.message))
                      }
                      title={p.pinned ? "取消置顶" : "置顶"}
                      className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100"
                    >
                      {p.pinned ? (
                        <PinOff className="w-3.5 h-3.5" />
                      ) : (
                        <Pin className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      onClick={() =>
                        api
                          .deleteBoardPost(p.id)
                          .then(onChanged)
                          .catch((e) => notify(e.message))
                      }
                      title="删除"
                      className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-rose-400"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
              <p className="text-sm text-zinc-200 whitespace-pre-wrap break-words">
                {p.content}
              </p>
            </article>
          );
        })}
      </div>
    </div>
  );
}

/* ============================================================================
 * 2. Inbox Panel
 * ========================================================================== */
function InboxPanel({
  messages,
  machines,
  onChanged,
  notify,
}: {
  messages: InboxMessage[];
  machines: Machine[];
  onChanged: () => void;
  notify: (m: string) => void;
}) {
  const [toMachine, setToMachine] = useState("*");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [filter, setFilter] = useState<"all" | "unread" | "read" | "archived">("all");
  const [sending, setSending] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!body.trim()) return;
    setSending(true);
    try {
      await api.sendInbox({ to_machine_id: toMachine, subject, body });
      setSubject("");
      setBody("");
      notify("消息已投递到收件箱");
      onChanged();
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  const filtered =
    filter === "all" ? messages : messages.filter((m) => m.status === filter);

  return (
    <div className="space-y-5">
      <form
        onSubmit={submit}
        className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <select
            value={toMachine}
            onChange={(e) => setToMachine(e.target.value)}
            className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
          >
            <option value="*">广播给所有机器 (*)</option>
            {machines.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name} ({m.id})
              </option>
            ))}
          </select>
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="主题（可选）"
            className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
          />
        </div>
        <textarea
          rows={2}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="发送给指定电脑的收件箱消息..."
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
        />
        <div className="flex justify-end">
          <button
            type="submit"
            disabled={sending || !body.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white"
          >
            <Send className="w-3.5 h-3.5" />
            发送消息
          </button>
        </div>
      </form>

      <div className="flex gap-1.5">
        {(["all", "unread", "read", "archived"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setFilter(s)}
            className={`px-2.5 py-1 rounded-lg text-xs border ${
              filter === s
                ? "border-zinc-500 bg-zinc-800 text-zinc-100"
                : "border-zinc-800 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {s === "all"
              ? "全部"
              : s === "unread"
              ? "未读"
              : s === "read"
              ? "已读"
              : "已归档"}
          </button>
        ))}
      </div>

      <div className="space-y-2.5">
        {filtered.length === 0 && (
          <p className="text-center text-sm text-zinc-500 py-10">收件箱为空</p>
        )}
        {filtered.map((m) => (
          <div
            key={m.id}
            className={`rounded-xl border p-4 space-y-2 ${
              m.status === "unread"
                ? "border-emerald-500/40 bg-emerald-500/5"
                : "border-zinc-800 bg-zinc-900/40"
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-xs text-zinc-300">
                    {m.from_id} → {m.to_machine_id === "*" ? "全部(*)" : m.to_machine_id}
                  </span>
                  {m.subject && (
                    <span className="text-sm font-medium text-zinc-100">{m.subject}</span>
                  )}
                </div>
                <p className="text-xs text-zinc-500">{formatTime(m.created_at)}</p>
              </div>
              <div className="flex items-center gap-1.5">
                {m.status !== "read" && (
                  <button
                    onClick={() =>
                      api.updateInboxStatus(m.id, "read").then(onChanged)
                    }
                    className="px-2 py-1 rounded border border-zinc-700 hover:bg-zinc-800 text-xs text-zinc-300"
                  >
                    标为已读
                  </button>
                )}
                {m.status !== "archived" && (
                  <button
                    onClick={() =>
                      api.updateInboxStatus(m.id, "archived").then(onChanged)
                    }
                    className="px-2 py-1 rounded border border-zinc-800 hover:bg-zinc-800 text-xs text-zinc-400"
                  >
                    归档
                  </button>
                )}
              </div>
            </div>
            <p className="text-sm text-zinc-200 whitespace-pre-wrap break-words">
              {m.body}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ============================================================================
 * 3. Tasks Panel
 * ========================================================================== */
function TasksPanel({
  tasks,
  machines,
  identity,
  onChanged,
  notify,
}: {
  tasks: TaskItem[];
  machines: Machine[];
  identity: AuthIdentity;
  onChanged: () => void;
  notify: (m: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [payload, setPayload] = useState("");
  const [target, setTarget] = useState("any");
  const [priority, setPriority] = useState(0);
  const [forceDispatch, setForceDispatch] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [resultDraft, setResultDraft] = useState<Record<string, string>>({});

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    try {
      await api.createTask({
        title,
        payload,
        to_machine_id: target === "any" ? null : target,
        priority,
        ...(target !== "any" && forceDispatch ? { force: true } : {}),
      });
      setTitle("");
      setPayload("");
      setPriority(0);
      setForceDispatch(false);
      notify("任务已派发");
      onChanged();
    } catch (err) {
      const e = err as Error & { code?: string; data?: Record<string, unknown> };
      if (e.code === "QUOTA_DISPATCH_BLOCKED") {
        const rem = e.data?.remaining_pct;
        const resetAt = typeof e.data?.reset_at === "string" ? formatTime(e.data.reset_at) : null;
        notify(
          `派发被额度门控拦截: ${e.message}${rem !== null && rem !== undefined ? ` (剩余 ${rem}%)` : ""}${resetAt ? ` · 重置 ${resetAt}` : ""}`
        );
      } else {
        notify(e.message);
      }
    }
  }

  const filtered =
    statusFilter === "all" ? tasks : tasks.filter((t) => t.status === statusFilter);
  const selectedTargetMachine =
    target !== "any" ? machines.find((m) => m.id === target) ?? null : null;

  return (
    <div className="space-y-5">
      <form
        onSubmit={submit}
        className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3"
      >
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="任务标题，例如：拉取主干并跑 E2E"
            className="sm:col-span-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
          />
          <select
            value={target}
            onChange={(e) => {
              setTarget(e.target.value);
              if (e.target.value === "any") setForceDispatch(false);
            }}
            className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
          >
            <option value="any">任意机器抢单 (any)</option>
            {machines.map((m) => {
              const gateTag = m.dispatch_gate?.blocked
                ? " [已停派]"
                : m.quota?.remaining_pct !== null && m.quota?.remaining_pct !== undefined
                ? ` [余 ${m.quota.remaining_pct}%]`
                : "";
              return (
                <option key={m.id} value={m.id}>
                  指定: {m.name} ({m.id}){gateTag}
                </option>
              );
            })}
          </select>
          <select
            value={priority}
            onChange={(e) => setPriority(Number(e.target.value))}
            className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
          >
            <option value={0}>优先级: 普通 (0)</option>
            <option value={1}>优先级: 高 (1)</option>
            <option value={2}>优先级: 紧急 (2)</option>
          </select>
        </div>
        <textarea
          rows={2}
          value={payload}
          onChange={(e) => setPayload(e.target.value)}
          placeholder="任务详细说明 / JSON 参数 / 执行命令（可选）"
          className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono focus:border-emerald-500 focus:outline-none"
        />
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            {target !== "any" && (
              <label className="inline-flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={forceDispatch}
                  onChange={(e) => setForceDispatch(e.target.checked)}
                  className="rounded border-zinc-700 bg-zinc-900"
                />
                <span>强制派发（忽略额度 / 暂停门控）</span>
                {selectedTargetMachine?.dispatch_gate?.blocked && !forceDispatch && (
                  <span className="text-amber-300">
                    · 当前目标已触发门控，直接派发将返回 409
                  </span>
                )}
              </label>
            )}
          </div>
          <button
            type="submit"
            disabled={!title.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white"
          >
            <Plus className="w-3.5 h-3.5" />
            派发任务
          </button>
        </div>
      </form>

      <div className="flex gap-1.5 flex-wrap">
        {["all", "pending", "claimed", "running", "done", "failed", "cancelled"].map(
          (s) => (
            <button
              key={s}
              onClick={() => setStatusFilter(s)}
              className={`px-2.5 py-1 rounded-lg text-xs border ${
                statusFilter === s
                  ? "border-zinc-500 bg-zinc-800 text-zinc-100"
                  : "border-zinc-800 text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {s}
            </button>
          )
        )}
      </div>

      <div className="space-y-3">
        {filtered.length === 0 && (
          <p className="text-center text-sm text-zinc-500 py-10">暂无任务</p>
        )}
        {filtered.map((t) => {
          const canOperate =
            identity.role === "admin" || t.claimed_by === identity.id;
          const canClaim =
            t.status === "pending" &&
            (identity.role === "admin" ||
              !t.to_machine_id ||
              t.to_machine_id === identity.id);
          const canCancel =
            (t.status === "pending" ||
              t.status === "claimed" ||
              t.status === "running") &&
            (identity.role === "admin" || t.from_id === identity.id);

          return (
            <div
              key={t.id}
              className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2 flex-wrap">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`text-[11px] px-2 py-0.5 rounded-full border font-mono ${STATUS_STYLE[t.status]}`}
                    >
                      {t.status}
                    </span>
                    <span className="font-medium text-sm">{t.title}</span>
                    {t.priority > 0 && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300">
                        P{t.priority}
                      </span>
                    )}
                    {t.forced && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-mono">
                        force
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-zinc-400 font-mono">
                    {t.id} · 派发者: {t.from_id} → 目标:{" "}
                    {t.to_machine_id ?? "any"}
                    {t.claimed_by ? ` · 认领者: ${t.claimed_by}` : ""} ·{" "}
                    {formatTime(t.created_at)}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {canClaim && (
                    <button
                      onClick={() =>
                        api
                          .claimTask(t.id)
                          .then(() => {
                            notify("已认领任务");
                            onChanged();
                          })
                          .catch((e) => notify(e.message))
                      }
                      className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs text-white"
                    >
                      认领
                    </button>
                  )}
                  {t.status === "claimed" && canOperate && (
                    <button
                      onClick={() =>
                        api
                          .startTask(t.id)
                          .then(onChanged)
                          .catch((e) => notify(e.message))
                      }
                      className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-xs text-white"
                    >
                      开始执行
                    </button>
                  )}
                  {canCancel && (
                    <button
                      onClick={() =>
                        api
                          .cancelTask(t.id)
                          .then(onChanged)
                          .catch((e) => notify(e.message))
                      }
                      className="px-2.5 py-1 rounded-lg border border-zinc-700 hover:bg-zinc-800 text-xs text-zinc-400"
                    >
                      取消
                    </button>
                  )}
                </div>
              </div>

              {t.payload && (
                <pre className="rounded-lg bg-zinc-950 border border-zinc-800/80 p-2.5 text-xs text-zinc-300 overflow-x-auto whitespace-pre-wrap">
                  {t.payload}
                </pre>
              )}

              {(t.status === "claimed" || t.status === "running") && canOperate && (
                <div className="flex gap-2 pt-1">
                  <input
                    value={resultDraft[t.id] ?? ""}
                    onChange={(e) =>
                      setResultDraft((prev) => ({ ...prev, [t.id]: e.target.value }))
                    }
                    placeholder="填写执行结果或失败原因..."
                    className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    onClick={() =>
                      api
                        .completeTask(t.id, resultDraft[t.id] ?? "")
                        .then(() => {
                          notify("任务已完成");
                          onChanged();
                        })
                        .catch((e) => notify(e.message))
                    }
                    className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs text-white"
                  >
                    标记完成
                  </button>
                  <button
                    onClick={() =>
                      api
                        .failTask(t.id, resultDraft[t.id] || "执行失败")
                        .then(() => {
                          notify("任务已标记失败");
                          onChanged();
                        })
                        .catch((e) => notify(e.message))
                    }
                    className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs text-white"
                  >
                    标记失败
                  </button>
                </div>
              )}

              {t.result && (
                <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-xs text-emerald-200 whitespace-pre-wrap">
                  结果: {t.result}
                </div>
              )}
              {t.error && (
                <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 px-3 py-2 text-xs text-rose-200 whitespace-pre-wrap">
                  错误: {t.error}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/* ============================================================================
 * 4. Threads Panel（双机/多机私聊话题窗口）
 * ========================================================================== */
function ThreadsPanel({
  threads,
  machines,
  identity,
  onChanged,
  notify,
}: {
  threads: ThreadSummary[];
  machines: Machine[];
  identity: AuthIdentity;
  onChanged: () => void;
  notify: (m: string) => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(threads[0]?.id ?? null);
  const [activeThread, setActiveThread] = useState<ThreadSummary | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [msgInput, setMsgInput] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [topic, setTopic] = useState("");
  const [selectedMachines, setSelectedMachines] = useState<string[]>([]);
  const [firstMsg, setFirstMsg] = useState("");

  const loadMessages = useCallback(async (id: string) => {
    try {
      const res = await api.getThreadMessages(id);
      setActiveThread(res.thread);
      setMessages(res.messages);
    } catch {
      setActiveThread(null);
      setMessages([]);
    }
  }, []);

  useEffect(() => {
    if (selectedId) {
      loadMessages(selectedId);
    }
  }, [selectedId, loadMessages]);

  async function createThread(e: React.FormEvent) {
    e.preventDefault();
    if (!topic.trim() || selectedMachines.length === 0) return;
    try {
      const res = await api.createThread({
        topic,
        participants: selectedMachines,
        initial_message: firstMsg || undefined,
      });
      setTopic("");
      setSelectedMachines([]);
      setFirstMsg("");
      setShowNew(false);
      onChanged();
      setSelectedId(res.thread.id);
      notify("已开启私聊话题");
    } catch (err) {
      notify((err as Error).message);
    }
  }

  async function sendMsg(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedId || !msgInput.trim()) return;
    try {
      await api.sendThreadMessage(selectedId, msgInput);
      setMsgInput("");
      await loadMessages(selectedId);
      onChanged();
    } catch (err) {
      notify((err as Error).message);
    }
  }

  function toggleParticipant(id: string) {
    setSelectedMachines((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4 min-h-[520px]">
      {/* Left: Thread list */}
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-zinc-300 uppercase tracking-wider">
            私聊话题
          </h2>
          <button
            onClick={() => setShowNew((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-2.5 py-1 text-xs text-white"
          >
            <Plus className="w-3 h-3" />
            新建话题
          </button>
        </div>

        {showNew && (
          <form
            onSubmit={createThread}
            className="rounded-lg border border-zinc-700 bg-zinc-950 p-3 space-y-2.5"
          >
            <input
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="话题名称，例如：排查编译报错"
              className="w-full rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
            />
            <div className="space-y-1">
              <p className="text-[11px] text-zinc-400">选择参与机器：</p>
              <div className="flex flex-wrap gap-1.5">
                {machines.map((m) => {
                  const checked = selectedMachines.includes(m.id);
                  return (
                    <button
                      type="button"
                      key={m.id}
                      onClick={() => toggleParticipant(m.id)}
                      className={`px-2 py-0.5 rounded text-xs font-mono border ${
                        checked
                          ? "border-emerald-500 bg-emerald-500/20 text-emerald-200"
                          : "border-zinc-700 text-zinc-400"
                      }`}
                    >
                      {m.id}
                    </button>
                  );
                })}
              </div>
            </div>
            <input
              value={firstMsg}
              onChange={(e) => setFirstMsg(e.target.value)}
              placeholder="首条消息（可选）"
              className="w-full rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!topic.trim() || selectedMachines.length === 0}
              className="w-full rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 py-1.5 text-xs font-medium text-white"
            >
              创建话题
            </button>
          </form>
        )}

        <div className="space-y-1.5 overflow-y-auto flex-1">
          {threads.length === 0 && (
            <p className="text-xs text-zinc-500 text-center py-8">暂无私聊话题</p>
          )}
          {threads.map((t) => (
            <button
              key={t.id}
              onClick={() => setSelectedId(t.id)}
              className={`w-full text-left rounded-lg border p-2.5 space-y-1 transition ${
                selectedId === t.id
                  ? "border-emerald-500/60 bg-emerald-500/10"
                  : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-zinc-100 truncate">
                  {t.topic}
                </span>
                <span className="text-[10px] text-zinc-500 font-mono">
                  {t.status}
                </span>
              </div>
              <p className="text-[11px] text-zinc-400 font-mono truncate">
                {t.participants.join(" ↔ ")}
              </p>
              {t.last_message && (
                <p className="text-[11px] text-zinc-500 truncate">
                  {t.last_message.sender_name}: {t.last_message.body}
                </p>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* Right: Chat stream */}
      <div className="md:col-span-2 rounded-xl border border-zinc-800 bg-zinc-900/40 flex flex-col">
        {!activeThread ? (
          <div className="flex-1 flex items-center justify-center text-sm text-zinc-500">
            在左侧选择一个话题开始对话
          </div>
        ) : (
          <>
            <div className="p-3.5 border-b border-zinc-800 flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">{activeThread.topic}</h3>
                <p className="text-xs text-zinc-400 font-mono">
                  参与者: {activeThread.participants.join(", ")} · {activeThread.id}
                </p>
              </div>
              <button
                onClick={() =>
                  api
                    .updateThreadStatus(
                      activeThread.id,
                      activeThread.status === "open" ? "closed" : "open"
                    )
                    .then(() => {
                      loadMessages(activeThread.id);
                      onChanged();
                    })
                }
                className="px-2.5 py-1 rounded-lg border border-zinc-700 hover:bg-zinc-800 text-xs text-zinc-300"
              >
                {activeThread.status === "open" ? "关闭话题" : "重新打开"}
              </button>
            </div>

            <div className="flex-1 p-4 space-y-3 overflow-y-auto max-h-[420px]">
              {messages.length === 0 && (
                <p className="text-xs text-zinc-500 text-center py-8">
                  还没有消息，发第一条吧
                </p>
              )}
              {messages.map((m) => {
                const mine = m.sender_id === identity.id;
                return (
                  <div
                    key={m.id}
                    className={`flex flex-col ${mine ? "items-end" : "items-start"}`}
                  >
                    <span className="text-[10px] text-zinc-500 font-mono mb-1">
                      {m.sender_name} ({m.sender_id}) · {formatTime(m.created_at)}
                    </span>
                    <div
                      className={`max-w-[85%] rounded-xl px-3 py-2 text-sm whitespace-pre-wrap break-words ${
                        mine
                          ? "bg-emerald-600 text-white"
                          : "bg-zinc-800 text-zinc-100"
                      }`}
                    >
                      {m.body}
                    </div>
                  </div>
                );
              })}
            </div>

            <form
              onSubmit={sendMsg}
              className="p-3 border-t border-zinc-800 flex gap-2"
            >
              <input
                value={msgInput}
                onChange={(e) => setMsgInput(e.target.value)}
                disabled={activeThread.status !== "open"}
                placeholder={
                  activeThread.status === "open"
                    ? "输入私聊消息..."
                    : "该话题已关闭"
                }
                className="flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={activeThread.status !== "open" || !msgInput.trim()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-2 text-xs font-medium text-white"
              >
                <Send className="w-3.5 h-3.5" />
                发送
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

/* ============================================================================
 * 5. Machines & Keys Panel
 * ========================================================================== */
const QUOTA_STATUS_BADGE: Record<
  QuotaStatus,
  { label: string; className: string }
> = {
  ok: {
    label: "正常",
    className: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  },
  low: {
    label: "低额度",
    className: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  },
  exhausted: {
    label: "已耗尽",
    className: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  },
};

function MachinesPanel({
  machines,
  globalQuotaPolicy,
  joinRequests,
  joinCodeStatus,
  identity,
  onChanged,
  notify,
}: {
  machines: Machine[];
  globalQuotaPolicy: GlobalQuotaPolicy | null;
  joinRequests: JoinRequest[];
  joinCodeStatus: JoinCodeStatus | null;
  identity: AuthIdentity;
  onChanged: () => void;
  notify: (m: string) => void;
}) {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [caps, setCaps] = useState("");
  const [issuedKey, setIssuedKey] = useState<{ machineId: string; key: string } | null>(
    null
  );
  const [issuedJoinCode, setIssuedJoinCode] = useState<string | null>(null);
  const [approveIdDraft, setApproveIdDraft] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);

  const [globalThresholdDraft, setGlobalThresholdDraft] = useState<string>(
    String(globalQuotaPolicy?.stop_dispatch_below_pct ?? 10)
  );
  const [globalReasonDraft, setGlobalReasonDraft] = useState<string>(
    globalQuotaPolicy?.pause_reason ?? ""
  );
  const [savingGlobalPolicy, setSavingGlobalPolicy] = useState(false);

  const [thresholdDrafts, setThresholdDrafts] = useState<Record<string, string>>({});
  const [reasonDrafts, setReasonDrafts] = useState<Record<string, string>>({});
  const [savingMachineId, setSavingMachineId] = useState<string | null>(null);

  useEffect(() => {
    if (globalQuotaPolicy) {
      setGlobalThresholdDraft(String(globalQuotaPolicy.stop_dispatch_below_pct));
      setGlobalReasonDraft(globalQuotaPolicy.pause_reason);
    }
  }, [globalQuotaPolicy]);

  async function saveGlobalPolicy(patch: {
    stop_dispatch_below_pct?: number;
    dispatch_paused?: boolean;
    pause_reason?: string;
  }) {
    setSavingGlobalPolicy(true);
    try {
      await api.updateGlobalQuotaPolicy(patch);
      notify("已更新全局派发策略");
      onChanged();
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSavingGlobalPolicy(false);
    }
  }

  async function saveMachinePolicy(
    machineId: string,
    patch: {
      stop_dispatch_below_pct?: number | null;
      dispatch_paused?: boolean;
      pause_reason?: string;
      pause_until?: string | null;
    }
  ) {
    setSavingMachineId(machineId);
    try {
      await api.updateMachineQuotaPolicy(machineId, patch);
      notify(`已更新 ${machineId} 派发策略`);
      onChanged();
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setSavingMachineId(null);
    }
  }

  async function register(e: React.FormEvent) {
    e.preventDefault();
    if (!id.trim()) return;
    try {
      const res = await api.createMachine({
        id: id.trim().toLowerCase(),
        name: name.trim() || id.trim(),
        capabilities: caps
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setIssuedKey({ machineId: res.machine.id, key: res.key });
      setId("");
      setName("");
      setCaps("");
      notify(`已注册机器 ${res.machine.id}`);
      onChanged();
    } catch (err) {
      notify((err as Error).message);
    }
  }

  function copyText(tag: string, text: string) {
    navigator.clipboard.writeText(text);
    setCopied(tag);
    setTimeout(() => setCopied((cur) => (cur === tag ? null : cur)), 2000);
  }

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const universalPrompt = issuedJoinCode
    ? `请一步到位帮我接入 Machine Board 共享协作网络并启动后台常驻任务执行器：\n1. 下载最新 CLI：mkdir -p ~/.local/bin && curl -fsSL https://raw.githubusercontent.com/B1lli/machine-board/main/cli/mb.mjs -o ~/.local/bin/mb.mjs && chmod +x ~/.local/bin/mb.mjs\n2. 如果 ~/.machine-board/config.json 不存在，执行：node ~/.local/bin/mb.mjs join "${origin}" "${issuedJoinCode}" --start-worker（等待管理员批准后会自动保存专属密钥并后台拉起常驻 worker）；如果已经入网，直接执行：node ~/.local/bin/mb.mjs worker --daemon\n3. 执行 node ~/.local/bin/mb.mjs whoami 与 node ~/.local/bin/mb.mjs worker-status 确认已在线且常驻 worker 正在运行（日志位于 ~/.machine-board/worker.log），然后回报结果。`
    : "";

  return (
    <div className="space-y-5">
      {/* 1. 待审批敲门入网请求（管理员） */}
      {identity.role === "admin" && joinRequests.length > 0 && (
        <div className="rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold text-amber-300 uppercase tracking-wider">
              待审批入网申请 ({joinRequests.length})
            </h2>
            <span className="text-[11px] text-amber-200/80">
              批准后对方将一次性领走独立 MB_KEY（10 分钟内有效，领完即焚）
            </span>
          </div>
          <div className="space-y-2.5">
            {joinRequests.map((req) => (
              <div
                key={req.id}
                className="rounded-lg border border-amber-500/30 bg-zinc-950/80 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-medium text-sm text-zinc-100">
                      {req.display_name}
                    </span>
                    <span className="font-mono text-xs text-amber-300">
                      ({req.requested_machine_id})
                    </span>
                    {req.source_ip && (
                      <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400">
                        IP: {req.source_ip}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-zinc-400 font-mono truncate">
                    {req.id} · {formatTime(req.created_at)}
                    {req.capabilities.length > 0
                      ? ` · caps: ${req.capabilities.join(",")}`
                      : ""}
                  </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    value={approveIdDraft[req.id] ?? req.requested_machine_id}
                    onChange={(e) =>
                      setApproveIdDraft((prev) => ({
                        ...prev,
                        [req.id]: e.target.value,
                      }))
                    }
                    placeholder="最终机器 ID"
                    className="w-36 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs font-mono focus:border-emerald-500 focus:outline-none"
                  />
                  <button
                    onClick={() =>
                      api
                        .approveJoinRequest(req.id, {
                          machine_id:
                            (approveIdDraft[req.id] ?? req.requested_machine_id).trim(),
                        })
                        .then((res) => {
                          notify(`已批准 ${res.machine.id} 入网`);
                          onChanged();
                        })
                        .catch((e) => notify(e.message))
                    }
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white"
                  >
                    批准入网
                  </button>
                  <button
                    onClick={() =>
                      api
                        .rejectJoinRequest(req.id)
                        .then(() => {
                          notify("已拒绝该入网申请");
                          onChanged();
                        })
                        .catch((e) => notify(e.message))
                    }
                    className="px-2.5 py-1.5 rounded-lg border border-rose-500/40 hover:bg-rose-500/10 text-xs text-rose-300"
                  >
                    拒绝
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 2. 敲门码管理（管理员） */}
      {identity.role === "admin" && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div>
              <h2 className="text-xs font-semibold text-zinc-300 uppercase tracking-wider">
                通用敲门码（同一句 Prompt 快速入网 + 人工审批）
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                {joinCodeStatus?.configured
                  ? `已启用敲门入网（更新于 ${formatTime(joinCodeStatus.updated_at)}）· 拿到敲门码仅能提交申请，必须你点批准才发密钥`
                  : "当前未启用敲门码，点击右侧按钮生成一个即可给任意电脑/同事发统一 Prompt 入网"}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() =>
                  api
                    .rotateJoinCode()
                    .then((res) => {
                      setIssuedJoinCode(res.join_code);
                      notify("已生成新敲门码（旧码立即失效）");
                      onChanged();
                    })
                    .catch((e) => notify(e.message))
                }
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white"
              >
                {joinCodeStatus?.configured ? "轮换敲门码" : "生成敲门码"}
              </button>
              {joinCodeStatus?.configured && (
                <button
                  onClick={() =>
                    api
                      .disableJoinCode()
                      .then(() => {
                        setIssuedJoinCode(null);
                        notify("已关闭敲门入网");
                        onChanged();
                      })
                      .catch((e) => notify(e.message))
                  }
                  className="px-2.5 py-1.5 rounded-lg border border-zinc-700 hover:bg-zinc-800 text-xs text-zinc-400"
                >
                  关闭敲门
                </button>
              )}
            </div>
          </div>

          {issuedJoinCode && (
            <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-emerald-300">
                  新敲门码（仅展示一次，可直接复制下方通用 Prompt 保存到备忘录）
                </span>
                <button
                  onClick={() => setIssuedJoinCode(null)}
                  className="text-xs text-zinc-400 hover:text-zinc-200"
                >
                  收起
                </button>
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded bg-zinc-950 border border-zinc-800 px-2.5 py-1.5 text-xs text-emerald-300 font-mono">
                  {issuedJoinCode}
                </code>
                <button
                  onClick={() => copyText("joinCode", issuedJoinCode)}
                  className="inline-flex items-center gap-1 rounded bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1.5 text-xs text-zinc-100"
                >
                  {copied === "joinCode" ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  {copied === "joinCode" ? "已复制" : "复制码"}
                </button>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-zinc-400">
                    发给任意 Agent 的一模一样通用 Prompt：
                  </span>
                  <button
                    onClick={() => copyText("prompt", universalPrompt)}
                    className="inline-flex items-center gap-1 rounded bg-emerald-600/80 hover:bg-emerald-500 px-2 py-1 text-[11px] text-white"
                  >
                    {copied === "prompt" ? (
                      <Check className="w-3 h-3" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    {copied === "prompt" ? "已复制 Prompt" : "复制通用 Prompt"}
                  </button>
                </div>
                <pre className="rounded bg-zinc-950 border border-zinc-800 p-2.5 text-[11px] text-zinc-200 whitespace-pre-wrap break-all font-mono">
                  {universalPrompt}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}

      {issuedKey && (
        <div className="rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-amber-300 text-sm font-medium">
              <KeyRound className="w-4 h-4" />
              机器 {issuedKey.machineId} 的独立密钥（仅显示一次，请立即保存）
            </div>
            <button
              onClick={() => setIssuedKey(null)}
              className="text-xs text-zinc-400 hover:text-zinc-200"
            >
              关闭
            </button>
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 text-xs text-emerald-300 font-mono break-all">
              {issuedKey.key}
            </code>
            <button
              onClick={() => copyText("machineKey", issuedKey.key)}
              className="inline-flex items-center gap-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 px-3 py-2 text-xs text-zinc-100"
            >
              {copied === "machineKey" ? (
                <Check className="w-3.5 h-3.5" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copied === "machineKey" ? "已复制" : "复制"}
            </button>
          </div>
          <pre className="rounded-lg bg-zinc-950/80 border border-zinc-800 p-2.5 text-[11px] text-zinc-300 font-mono overflow-x-auto">
{`export MB_URL="${origin}"
export MB_KEY="${issuedKey.key}"
node cli/mb.mjs whoami`}
          </pre>
        </div>
      )}

      {identity.role === "admin" && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div>
              <h2 className="text-xs font-semibold text-zinc-300 uppercase tracking-wider flex items-center gap-1.5">
                <Gauge className="w-3.5 h-3.5 text-emerald-400" />
                全局额度监控与停止派发策略
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                未单独配置阈值的机器继承此默认阈值；开启全局暂停后，所有机器的派发与自动抢单都会被门控拦截。
              </p>
            </div>
            {globalQuotaPolicy?.dispatch_paused && (
              <span className="text-[11px] px-2 py-0.5 rounded-full border border-rose-500/40 bg-rose-500/15 text-rose-300 font-medium">
                全局已停派
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <label className="inline-flex items-center gap-1.5 text-xs text-zinc-300">
              <span>默认低于</span>
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                value={globalThresholdDraft}
                onChange={(e) => setGlobalThresholdDraft(e.target.value)}
                className="w-16 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs font-mono text-zinc-100 focus:border-emerald-500 focus:outline-none"
              />
              <span>% 停止派发</span>
            </label>
            <input
              value={globalReasonDraft}
              onChange={(e) => setGlobalReasonDraft(e.target.value)}
              placeholder="全局停派/备注原因（可选）"
              className="flex-1 min-w-[180px] rounded border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-200 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={savingGlobalPolicy}
              onClick={() => {
                const num = Number(globalThresholdDraft);
                if (!Number.isFinite(num) || num < 0 || num > 100) {
                  notify("全局阈值必须是 0-100 的数字");
                  return;
                }
                saveGlobalPolicy({
                  stop_dispatch_below_pct: num,
                  pause_reason: globalReasonDraft.trim(),
                });
              }}
              className="px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-xs text-zinc-100 border border-zinc-700"
            >
              保存全局阈值
            </button>
            <button
              type="button"
              disabled={savingGlobalPolicy}
              onClick={() =>
                saveGlobalPolicy({
                  dispatch_paused: !globalQuotaPolicy?.dispatch_paused,
                  pause_reason: globalReasonDraft.trim(),
                })
              }
              className={`inline-flex items-center gap-1 px-3 py-1 rounded-lg text-xs font-medium disabled:opacity-50 ${
                globalQuotaPolicy?.dispatch_paused
                  ? "bg-emerald-600 hover:bg-emerald-500 text-white"
                  : "border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-300"
              }`}
            >
              {globalQuotaPolicy?.dispatch_paused ? (
                <>
                  <Play className="w-3 h-3" />
                  恢复全局派发
                </>
              ) : (
                <>
                  <Pause className="w-3 h-3" />
                  全局暂停派发
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {identity.role === "admin" && (
        <form
          onSubmit={register}
          className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3"
        >
          <h2 className="text-xs font-semibold text-zinc-300 uppercase tracking-wider">
            注册新电脑并签发独立密钥
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <input
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder="机器 ID（如 mac-studio）"
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm font-mono focus:border-emerald-500 focus:outline-none"
            />
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="显示名称（如 书房 Mac Studio）"
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            />
            <input
              value={caps}
              onChange={(e) => setCaps(e.target.value)}
              placeholder="能力标签（逗号分隔，如 gpu,docker）"
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={!id.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-1.5 text-xs font-medium text-white"
            >
              <Plus className="w-3.5 h-3.5" />
              注册并生成密钥
            </button>
          </div>
        </form>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {machines.length === 0 && (
          <p className="text-sm text-zinc-500 col-span-full text-center py-10">
            还没有注册任何机器
          </p>
        )}
        {machines.map((m) => {
          const gate = m.dispatch_gate;
          const policy = m.quota_policy;
          const activeQuota = m.quota;
          const remainingPct =
            activeQuota?.remaining_pct !== null && activeQuota?.remaining_pct !== undefined
              ? Math.max(0, Math.min(100, activeQuota.remaining_pct))
              : null;
          const thresholdVal =
            thresholdDrafts[m.id] ?? String(policy?.stop_dispatch_below_pct ?? 10);
          const reasonVal = reasonDrafts[m.id] ?? policy?.pause_reason ?? "";
          const savingThis = savingMachineId === m.id;

          const barColor =
            activeQuota?.status === "exhausted" || gate?.blocked
              ? "bg-rose-500"
              : activeQuota?.status === "low"
              ? "bg-amber-500"
              : "bg-emerald-500";
          const rawProfile = m.metadata?.agent_profile as
            | {
                harness?: string;
                current_model?: string | null;
                models?: Array<{
                  id: string;
                  efforts?: string[];
                  context_window?: number | null;
                }>;
              }
            | undefined;

          return (
            <div
              key={m.id}
              className={`rounded-xl border p-4 space-y-3 ${
                m.revoked_at
                  ? "border-zinc-800 bg-zinc-900/20 opacity-60"
                  : gate?.blocked
                  ? "border-rose-500/40 bg-zinc-900/60"
                  : "border-zinc-800 bg-zinc-900/50"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        m.revoked_at
                          ? "bg-zinc-600"
                          : m.online
                          ? "bg-emerald-400"
                          : "bg-zinc-500"
                      }`}
                    />
                    <span className="font-medium text-sm">{m.name}</span>
                    <span className="font-mono text-xs text-zinc-400">({m.id})</span>
                    {!m.revoked_at && activeQuota && (
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded-full border font-medium ${
                          QUOTA_STATUS_BADGE[activeQuota.status].className
                        }`}
                      >
                        {QUOTA_STATUS_BADGE[activeQuota.status].label}
                      </span>
                    )}
                    {!m.revoked_at && gate?.blocked && (
                      <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border border-rose-500/40 bg-rose-500/15 text-rose-300 font-medium">
                        <AlertTriangle className="w-2.5 h-2.5" />
                        已停派
                      </span>
                    )}
                    {!m.revoked_at && !activeQuota && !gate?.blocked && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full border border-zinc-700 bg-zinc-800/70 text-zinc-400">
                        未上报额度
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-zinc-500">
                    {m.revoked_at
                      ? `已吊销 (${formatTime(m.revoked_at)})`
                      : `最近在线: ${formatTime(m.last_seen_at)}`}
                  </p>
                  {rawProfile && (rawProfile.harness || rawProfile.current_model || (rawProfile.models && rawProfile.models.length > 0)) && (
                    <div className="pt-1 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap text-[11px] font-mono">
                        {rawProfile.harness && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300">
                            {rawProfile.harness}
                          </span>
                        )}
                        {rawProfile.current_model && (
                          <span className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700 text-zinc-200">
                            active: {rawProfile.current_model}
                          </span>
                        )}
                      </div>
                      {Array.isArray(rawProfile.models) && rawProfile.models.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {rawProfile.models.map((mod) => (
                            <span
                              key={mod.id}
                              className="px-1.5 py-0.5 rounded bg-zinc-950 border border-zinc-800 text-[10px] font-mono text-zinc-400"
                            >
                              {mod.id}
                              {mod.efforts && mod.efforts.length > 0
                                ? ` [${mod.efforts.join("/")}]`
                                : ""}
                              {mod.context_window
                                ? ` · ${
                                    mod.context_window >= 1_000_000
                                      ? `${(mod.context_window / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
                                      : `${Math.round(mod.context_window / 1000)}k`
                                  }`
                                : ""}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {identity.role === "admin" && (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() =>
                        api
                          .rotateMachineKey(m.id)
                          .then((res) => {
                            setIssuedKey({ machineId: m.id, key: res.key });
                            notify(`已轮换 ${m.id} 的密钥`);
                            onChanged();
                          })
                          .catch((e) => notify(e.message))
                      }
                      className="px-2 py-1 rounded border border-zinc-700 hover:bg-zinc-800 text-xs text-zinc-300"
                    >
                      轮换密钥
                    </button>
                    {!m.revoked_at && (
                      <button
                        onClick={() =>
                          api
                            .revokeMachine(m.id)
                            .then(() => {
                              notify(`已吊销 ${m.id}`);
                              onChanged();
                            })
                            .catch((e) => notify(e.message))
                        }
                        className="inline-flex items-center gap-1 px-2 py-1 rounded border border-rose-500/40 hover:bg-rose-500/10 text-xs text-rose-300"
                      >
                        <ShieldAlert className="w-3 h-3" />
                        吊销
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* 额度进度条与重置时间 */}
              {!m.revoked_at && activeQuota && (
                <div className="rounded-lg border border-zinc-800/90 bg-zinc-950/70 p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between text-xs gap-2 flex-wrap">
                    <span className="font-mono text-zinc-300 uppercase">
                      {activeQuota.provider}
                      {activeQuota.window_label ? ` · ${activeQuota.window_label}` : ""}
                    </span>
                    <span className="font-mono text-zinc-200">
                      剩余 {remainingPct !== null ? `${remainingPct}%` : "-"}
                      {activeQuota.used_pct !== null ? (
                        <span className="text-zinc-500"> (已用 {activeQuota.used_pct}%)</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="relative h-2 w-full rounded-full bg-zinc-800 overflow-hidden">
                    <div
                      className={`h-full transition-all ${barColor}`}
                      style={{ width: `${remainingPct ?? 0}%` }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-zinc-400 gap-2 flex-wrap">
                    <span>预计重置: {formatTime(activeQuota.reset_at)}</span>
                    <span>
                      停派线: {policy?.stop_dispatch_below_pct ?? 10}% · 上报{" "}
                      {formatTime(activeQuota.reported_at)}
                    </span>
                  </div>
                  {m.quotas.length > 1 && (
                    <div className="pt-1 border-t border-zinc-800/80 flex flex-wrap gap-2 text-[11px] text-zinc-400 font-mono">
                      {m.quotas
                        .filter((q) => q.provider !== activeQuota.provider)
                        .map((q) => (
                          <span key={q.provider}>
                            {q.provider}
                            {q.window_label ? `(${q.window_label})` : ""}: 余{" "}
                            {q.remaining_pct ?? "-"}%
                          </span>
                        ))}
                    </div>
                  )}
                </div>
              )}

              {!m.revoked_at && gate?.blocked && gate.message && (
                <p className="text-[11px] text-rose-300/90 bg-rose-500/10 border border-rose-500/30 rounded-lg px-2.5 py-1.5">
                  门控拦截中: {gate.message}
                </p>
              )}

              {/* 管理员快捷配置：停止阈值与暂停/恢复开关 */}
              {identity.role === "admin" && !m.revoked_at && (
                <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/50 p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <label className="inline-flex items-center gap-1.5 text-xs text-zinc-300">
                      <span>低于</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        value={thresholdVal}
                        onChange={(e) =>
                          setThresholdDrafts((prev) => ({
                            ...prev,
                            [m.id]: e.target.value,
                          }))
                        }
                        className="w-14 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-xs font-mono text-zinc-100 focus:border-emerald-500 focus:outline-none"
                      />
                      <span>% 停止派发</span>
                      <span className="text-[10px] text-zinc-500">
                        (
                        {policy?.stop_dispatch_below_pct_override !== null &&
                        policy?.stop_dispatch_below_pct_override !== undefined
                          ? "单机独立"
                          : "继承全局"}
                        )
                      </span>
                    </label>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={savingThis}
                        onClick={() => {
                          const num = Number(thresholdVal);
                          if (!Number.isFinite(num) || num < 0 || num > 100) {
                            notify("阈值必须是 0-100 之间的数字");
                            return;
                          }
                          saveMachinePolicy(m.id, {
                            stop_dispatch_below_pct: num,
                          });
                        }}
                        className="px-2 py-1 rounded border border-zinc-700 hover:bg-zinc-800 disabled:opacity-50 text-[11px] text-zinc-200"
                      >
                        保存阈值
                      </button>
                      {policy?.stop_dispatch_below_pct_override !== null &&
                        policy?.stop_dispatch_below_pct_override !== undefined && (
                          <button
                            type="button"
                            disabled={savingThis}
                            onClick={() => {
                              setThresholdDrafts((prev) => {
                                const next = { ...prev };
                                delete next[m.id];
                                return next;
                              });
                              saveMachinePolicy(m.id, {
                                stop_dispatch_below_pct: null,
                              });
                            }}
                            className="px-2 py-1 rounded border border-zinc-800 hover:bg-zinc-800 disabled:opacity-50 text-[11px] text-zinc-400"
                          >
                            继承全局
                          </button>
                        )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    <input
                      value={reasonVal}
                      onChange={(e) =>
                        setReasonDrafts((prev) => ({
                          ...prev,
                          [m.id]: e.target.value,
                        }))
                      }
                      placeholder="暂停/停派原因备注（可选）"
                      className="flex-1 min-w-[140px] rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:border-emerald-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={savingThis}
                      onClick={() => {
                        const nextPaused = !policy?.dispatch_paused;
                        saveMachinePolicy(m.id, {
                          dispatch_paused: nextPaused,
                          pause_reason: reasonVal.trim(),
                          ...(nextPaused ? {} : { pause_until: null }),
                        });
                      }}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium disabled:opacity-50 ${
                        policy?.dispatch_paused
                          ? "bg-emerald-600 hover:bg-emerald-500 text-white"
                          : "border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300"
                      }`}
                    >
                      {policy?.dispatch_paused ? (
                        <>
                          <Play className="w-3 h-3" />
                          恢复派发
                        </>
                      ) : (
                        <>
                          <Pause className="w-3 h-3" />
                          暂停派发
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}

              {m.capabilities.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {m.capabilities.map((c) => (
                    <span
                      key={c}
                      className="px-2 py-0.5 rounded bg-zinc-800 text-[11px] font-mono text-zinc-300"
                    >
                      {c}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
