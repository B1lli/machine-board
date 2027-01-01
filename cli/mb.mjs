#!/usr/bin/env node
/**
 * Machine Board 零依赖多机 CLI（兼容 Node 18+ 与 Bun）
 * 凭证加载优先级：
 *   1. 环境变量 MB_URL 与 MB_KEY
 *   2. 本机配置文件 ~/.machine-board/config.json（由 `mb join` 自动生成，权限 600）
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_DIR = path.join(os.homedir(), ".machine-board");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const PENDING_JOIN_PATH = path.join(CONFIG_DIR, "pending_join.json");
const JOIN_LOG_PATH = path.join(CONFIG_DIR, "join.log");
const WORKER_PID_PATH = path.join(CONFIG_DIR, "worker.pid");
const WORKER_LOG_PATH = path.join(CONFIG_DIR, "worker.log");
const WATCH_CURSOR_PATH = path.join(CONFIG_DIR, "watch_cursor.json");

export const DEFAULT_MINIMAL_WARN_CHARS = 8000;
export const DEFAULT_MINIMAL_MAX_CHARS = 24000;
export const DEFAULT_MINIMAL_SYSTEM_PROMPT =
  "You are a strict evaluator. Follow the rubric and output ONLY valid compact JSON matching the schema. No markdown fences, no commentary, no extra text.";
export const DEFAULT_LEAN_OUTPUT_SCHEMA = {
  score: "number",
  pass: "boolean",
  reason: "string (<=30 words)",
};
const MINIMAL_BLOAT_KEYS = [
  "messages",
  "history",
  "conversation",
  "conversation_history",
  "transcript",
  "chat_history",
];
const MINIMAL_PATH_KEYS = ["cwd", "repo", "repo_path", "workspace", "project_dir"];

function loadSavedConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {
    // Windows 等平台忽略 chmod
  }
}

const saved = loadSavedConfig();
const BASE_URL = (process.env.MB_URL || saved.url || "").replace(/\/+$/, "");
const API_KEY = process.env.MB_KEY || saved.key || "";

function usage() {
  console.log(`Machine Board CLI

快速入网（无需手动配置密钥，敲门等管理员一键批准后自动落盘）:
  mb join <hub_url> <join_code> [--id <machine_id>] [--name "<显示名>"] [--caps gpu,docker] [--start-worker]

常驻任务执行器（自动心跳 + 额度上报 + 门控停派感知 + 自动抢单；判分任务默认零包袱精简隔离执行）:
  mb worker [--daemon] [--interval 5] [--exec claude|codex] [--claude-bin claude] [--codex-bin codex] [--codex-sandbox workspace-write] [--quota-cmd "<cmd>"] [--quota-interval 60] [--timeout-sec 600]
  mb worker-status
  mb worker-stop

  --quota-cmd 标准 JSON 输出契约（单对象或数组，省略时 --exec codex 自动读取 ~/.codex/sessions 限流遥测）:
    {"provider":"codex","remaining_pct":42,"used_pct":58,"window_label":"5h","reset_at":"2026-12-09T12:00:00Z","status":"ok"}

日常命令（自动读取 MB_URL/MB_KEY 或 ~/.machine-board/config.json）:
  mb whoami
  mb heartbeat [--caps gpu,docker] [--probe-codex] [--quota-cmd "<cmd>"] [--quota-json '{...}']
  mb profile show
  mb profile set [--harness antigravity|claude-code|codex-cli] [--model <current_model>] [--models-json '<json|@file>']
  mb machines
  mb quota status [machine_id]
  mb quota probe [--quota-cmd "<cmd>"] [--provider codex|claude]

  mb board list
  mb board post <content> [--title "..."] [--pin]

  mb inbox list [--status unread|read|archived|all] [--since <id>]
  mb inbox send <to_machine_id|*> <body> [--subject "..."]
  mb inbox read <id>
  mb inbox archive <id>

  mb task list [--status pending|claimed|running|done|failed|all] [--mine]
  mb task create <to_machine_id|any> <title> [--payload "..."] [--priority 0] [--force] [--max-chars 24000] [--warn-chars 8000] [--allow-oversize]
  mb task create-lean <to_machine_id|any> <title> --rubric <text|@file> --input <text|@file> [--schema <json|@file>] [--model ...] [--effort low|medium|high] [--exec claude|codex] [--force] [--wait] [--dry-run]
  mb task batch-grade <to_machine_id|any> <title_prefix> --items <file.json|file.jsonl|-> [--rubric <text|@file>] [--schema <json|@file>] [--model ...] [--effort ...] [--concurrency 5] [--wait] [--dry-run]
  mb task wait <task_id> [--timeout-sec 300]
  mb task claim <task_id>
  mb task start <task_id>
  mb task complete <task_id> [result]
  mb task fail <task_id> [error]
  mb task cancel <task_id>

  mb dm list
  mb dm open <machine1,machine2> <topic> [--msg "首条消息"]
  mb dm read <thread_id> [--since <id>]
  mb dm send <thread_id> <message>
  mb dm close <thread_id>

跨平台事件监听（适用于 Antigravity / Claude Code / Codex 后台任务唤醒，空闲零 Token）:
  mb watch [--once|--stream] [--interval 5] [--timeout-sec 0] [--reset-cursor]

查另一台机器上的 Claude 对话记录（端到端加密，见 docs/transcripts.md）:
  mb tx --help

管理员命令（需配置 ADMIN_SECRET）:
  mb quota policy <machine_id|global> [--stop-below <pct|inherit>] [--pause|--resume] [--reason "..."] [--until <iso|none>]
  mb machine add <id> [name] [--caps a,b]
  mb machine rotate <id>
  mb machine revoke <id>
  mb join-code rotate|status|disable
  mb join-requests [pending|all]
  mb join-approve <request_id> [--id <machine_id>]
  mb join-reject <request_id>
`);
}

const BOOLEAN_FLAGS = new Set([
  "daemon",
  "mine",
  "pin",
  "foreground",
  "start-worker",
  "dry-run",
  "wait",
  "allow-oversize",
  "force",
  "pause",
  "resume",
  "probe-codex",
  "once",
  "stream",
  "reset-cursor",
]);

const VALUE_FLAGS = new Set([
  "id",
  "name",
  "caps",
  "interval",
  "timeout-sec",
  "claude-bin",
  "codex-bin",
  "codex-sandbox",
  "exec",
  "engine",
  "quota-cmd",
  "quota-interval",
  "quota-json",
  "harness",
  "models-json",
  "quota-provider",
  "provider",
  "stop-below",
  "reason",
  "until",
  "title",
  "status",
  "since",
  "subject",
  "payload",
  "priority",
  "msg",
  "rubric",
  "rubric-file",
  "input",
  "input-file",
  "schema",
  "schema-file",
  "instruction",
  "system-prompt",
  "model",
  "effort",
  "items",
  "concurrency",
  "max-chars",
  "warn-chars",
  "max-tokens",
]);

export function parseFlags(args) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      if (eqIdx !== -1) {
        const key = a.slice(2, eqIdx);
        flags[key] = a.slice(eqIdx + 1);
        continue;
      }
      const key = a.slice(2);
      const next = args[i + 1];
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else if (VALUE_FLAGS.has(key)) {
        if (next !== undefined) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      } else if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

async function callApi(endpoint, method = "GET", body, overrideBase, overrideKey) {
  const urlBase = (overrideBase ?? BASE_URL).replace(/\/+$/, "");
  const key = overrideKey ?? API_KEY;
  if (!urlBase || !key) {
    console.error(
      "错误: 未找到凭证。请先运行 `mb join <url> <join_code>` 入网，或设置环境变量 MB_URL 与 MB_KEY。"
    );
    process.exit(1);
  }
  const res = await fetch(`${urlBase}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${text || "(empty)"}`);
    process.exit(1);
  }
  return text ? JSON.parse(text) : {};
}

async function handleJoin(args) {
  const { positionals, flags } = parseFlags(args);
  const rawUrl = positionals[0];
  const joinCode = positionals[1];
  if (!rawUrl || !joinCode) {
    console.error("用法: mb join <hub_url> <join_code> [--id <id>] [--name \"...\"] [--caps a,b]");
    process.exit(1);
  }

  const hubUrl = rawUrl.replace(/\/+$/, "");
  const host = os.hostname();
  const machineId = typeof flags.id === "string" ? flags.id : host;
  const displayName = typeof flags.name === "string" ? flags.name : host;
  const capabilities =
    typeof flags.caps === "string"
      ? flags.caps.split(",").map((s) => s.trim()).filter(Boolean)
      : [os.platform(), os.arch()];

  const knockRes = await fetch(`${hubUrl}/api/join/knock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      join_code: joinCode,
      machine_id: machineId,
      name: displayName,
      capabilities,
      metadata: {
        hostname: host,
        platform: os.platform(),
        arch: os.arch(),
        cpus: os.cpus().length,
      },
    }),
  });

  if (!knockRes.ok) {
    console.error(`敲门失败 (HTTP ${knockRes.status})：请检查 Hub 地址或敲门码是否正确。`);
    process.exit(1);
  }

  const knock = await knockRes.json();
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const execEngine =
    typeof flags.exec === "string" && flags.exec.trim()
      ? flags.exec.trim().toLowerCase()
      : typeof flags.engine === "string" && flags.engine.trim()
      ? flags.engine.trim().toLowerCase()
      : "claude";
  const pendingState = {
    hub_url: hubUrl,
    request_id: knock.request_id,
    poll_token: knock.poll_token,
    requested_machine_id: knock.requested_machine_id,
    capabilities,
    start_worker: Boolean(flags["start-worker"]),
    exec_engine: execEngine,
    created_at: new Date().toISOString(),
  };
  fs.writeFileSync(PENDING_JOIN_PATH, JSON.stringify(pendingState, null, 2) + "\n", {
    mode: 0o600,
  });

  console.log(
    `🔔 已提交入网申请 (request_id=${knock.request_id}, 申请ID=${knock.requested_machine_id})`
  );

  if (!flags.foreground) {
    const outFd = fs.openSync(JOIN_LOG_PATH, "a");
    const child = spawn(process.execPath, [process.argv[1], "join-wait"], {
      detached: true,
      stdio: ["ignore", outFd, outFd],
      env: process.env,
    });
    child.unref();
    console.log(
      `⏳ 已转入后台持续等待管理员批准（最长 24 小时自动退出，pid=${child.pid}，日志: ${JOIN_LOG_PATH}）。`
    );
    console.log(
      `   管理员在 ${hubUrl} 点「批准入网」后，后台会自动保存密钥${pendingState.start_worker ? `并自动拉起常驻 ${execEngine} worker（无需二次发 Prompt）` : ""}。`
    );
    return;
  }

  console.log(`⏳ 请等待管理员在 ${hubUrl} 控制台点「批准入网」（最长等待 24 小时）...`);
  await handleJoinWait();
}

async function handleJoinWait() {
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(PENDING_JOIN_PATH, "utf8"));
  } catch {
    console.error("错误: 未找到待审批入网记录 (~/.machine-board/pending_join.json)");
    process.exit(1);
  }

  const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
  log(`join-wait started for ${pending.request_id} (${pending.requested_machine_id}), max_wait=24h`);

  const startedAt = Date.now();
  const deadline = startedAt + 24 * 60 * 60 * 1000;
  while (Date.now() < deadline) {
    const elapsedMs = Date.now() - startedAt;
    const sleepMs = elapsedMs < 5 * 60 * 1000 ? 3000 : 10_000;
    await new Promise((r) => setTimeout(r, sleepMs));
    try {
      const pollRes = await fetch(`${pending.hub_url}/api/join/poll`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          request_id: pending.request_id,
          poll_token: pending.poll_token,
        }),
      });
      if (!pollRes.ok) {
        log(`poll returned HTTP ${pollRes.status}`);
        continue;
      }
      const poll = await pollRes.json();
      if (poll.status === "pending") continue;
      if (poll.status === "rejected") {
        log("❌ 管理员已拒绝本次入网申请。");
        try {
          fs.unlinkSync(PENDING_JOIN_PATH);
        } catch {}
        process.exit(1);
      }
      if (poll.status === "expired" || poll.status === "claimed") {
        log(`❌ 申请已失效 (${poll.status})。`);
        try {
          fs.unlinkSync(PENDING_JOIN_PATH);
        } catch {}
        process.exit(1);
      }
      if (poll.status === "approved" && poll.key) {
        saveConfig({
          url: pending.hub_url,
          key: poll.key,
          machine_id: poll.machine_id,
          joined_at: new Date().toISOString(),
        });
        try {
          fs.unlinkSync(PENDING_JOIN_PATH);
        } catch {}
        await callApi(
          "/api/machines/heartbeat",
          "POST",
          { capabilities: pending.capabilities || [] },
          pending.hub_url,
          poll.key
        );
        log(`✅ 审批通过！已作为 '${poll.machine_id}' 正式入网，密钥已保存至 ${CONFIG_PATH}。`);
        if (pending.start_worker) {
          const workerArgs = pending.exec_engine ? ["--exec", pending.exec_engine] : [];
          await startWorkerDaemon(workerArgs);
        }
        return;
      }
    } catch (err) {
      log(`poll error: ${err.message}`);
    }
  }

  log("⌛ 等待审批超时（24 小时），自动停止。");
  process.exit(1);
}

function isPidAlive(pid) {
  if (!pid || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readWorkerPid() {
  try {
    const pid = Number(fs.readFileSync(WORKER_PID_PATH, "utf8").trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function stopWorkerDaemon() {
  const pid = readWorkerPid();
  if (!pid || !isPidAlive(pid)) {
    try {
      fs.unlinkSync(WORKER_PID_PATH);
    } catch {}
    console.log("worker 未在运行。");
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  try {
    fs.unlinkSync(WORKER_PID_PATH);
  } catch {}
  console.log(`已停止 worker (pid=${pid})。`);
}

function checkWorkerStatus() {
  const pid = readWorkerPid();
  const alive = isPidAlive(pid);
  console.log(
    JSON.stringify(
      {
        running: alive,
        pid: alive ? pid : null,
        log_path: WORKER_LOG_PATH,
      },
      null,
      2
    )
  );
}

async function startWorkerDaemon(extraArgs) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const oldPid = readWorkerPid();
  if (oldPid && isPidAlive(oldPid)) {
    try {
      process.kill(oldPid, "SIGTERM");
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }

  const outFd = fs.openSync(WORKER_LOG_PATH, "a");
  const scriptPath = process.argv[1];
  const filteredArgs = extraArgs.filter((a) => a !== "--daemon");
  const child = spawn(process.execPath, [scriptPath, "worker", ...filteredArgs], {
    detached: true,
    stdio: ["ignore", outFd, outFd],
    env: process.env,
  });
  fs.writeFileSync(WORKER_PID_PATH, `${child.pid}\n`, { mode: 0o600 });
  child.unref();

  await new Promise((r) => setTimeout(r, 800));
  if (!isPidAlive(child.pid)) {
    console.error(`❌ worker 启动后立即退出，请检查日志: ${WORKER_LOG_PATH}`);
    process.exit(1);
  }
  console.log(`🚀 常驻 worker 已后台启动 (pid=${child.pid})，日志: ${WORKER_LOG_PATH}`);
}

const GRADING_TASK_TYPES = new Set([
  "grade",
  "grading",
  "score",
  "scoring",
  "blind_review",
  "blind-review",
  "judge",
  "eval",
  "evaluation",
]);

const GRADING_KEYWORD_RE =
  /(判分|评分|打分|盲审|盲评|单题评审|自动阅卷|\bgrading\b|\bgrade\b|\bscoring\b|\bblind[-_\s]?review\b|\brubric\b)/i;

function parsePositiveInt(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function hasCliFlag(helpText, flag) {
  if (!helpText || !flag) return false;
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,\\[\\(])${escaped}(?=[\\s,=<>\\[\\]\\)]|$)`, "m").test(helpText);
}

export function estimateTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk++;
    }
  }
  const other = str.length - cjk;
  return Math.max(1, Math.ceil(cjk * 0.75 + other / 4));
}

export function createIsolatedTaskDir(taskId) {
  const safeId =
    String(taskId || "task")
      .replace(/[^a-zA-Z0-9_-]/g, "_")
      .slice(0, 48) || "task";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mb-lean-${safeId}-`));
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export function probeClaudeCli(claudeBin) {
  const res = spawnSync(claudeBin, ["--help"], { encoding: "utf8", timeout: 10000 });
  const text = `${res.stdout || ""}\n${res.stderr || ""}`;
  const available =
    !res.error && (res.status === 0 || hasCliFlag(text, "--print") || hasCliFlag(text, "-p"));
  return {
    available,
    supportsModel: hasCliFlag(text, "--model"),
    supportsEffort: hasCliFlag(text, "--effort"),
    supportsOutputFormat: hasCliFlag(text, "--output-format"),
    supportsSettingSources: hasCliFlag(text, "--setting-sources"),
    supportsStrictMcpConfig: hasCliFlag(text, "--strict-mcp-config"),
    supportsTools: hasCliFlag(text, "--tools"),
    supportsSystemPrompt: hasCliFlag(text, "--system-prompt"),
    supportsAppendSystemPrompt: hasCliFlag(text, "--append-system-prompt"),
    supportsNoSessionPersistence: hasCliFlag(text, "--no-session-persistence"),
    supportsDisableSlashCommands: hasCliFlag(text, "--disable-slash-commands"),
  };
}

export function probeCodexCli(codexBin) {
  let res = spawnSync(codexBin, ["exec", "--help"], { encoding: "utf8", timeout: 10000 });
  let text = `${res.stdout || ""}\n${res.stderr || ""}`;
  let usedTopLevelFallback = false;
  if (
    res.error ||
    (res.status !== 0 && !hasCliFlag(text, "--ephemeral") && !hasCliFlag(text, "--cd"))
  ) {
    res = spawnSync(codexBin, ["--help"], { encoding: "utf8", timeout: 10000 });
    text = `${res.stdout || ""}\n${res.stderr || ""}`;
    usedTopLevelFallback = true;
  }
  const hasTopLevelExec = /\bexec\b/.test(text);
  const available =
    !res.error &&
    (res.status === 0 ||
      hasCliFlag(text, "--ephemeral") ||
      hasCliFlag(text, "--skip-git-repo-check") ||
      hasCliFlag(text, "--cd"));
  const fallbackCaps = usedTopLevelFallback && res.status === 0 && hasTopLevelExec;
  return {
    available,
    supportsEphemeral: hasCliFlag(text, "--ephemeral") || fallbackCaps,
    supportsSkipGitRepoCheck: hasCliFlag(text, "--skip-git-repo-check") || fallbackCaps,
    supportsCd: hasCliFlag(text, "--cd") || hasCliFlag(text, "-C") || fallbackCaps,
    supportsSandbox: hasCliFlag(text, "--sandbox") || hasCliFlag(text, "-s") || fallbackCaps,
    supportsModel: hasCliFlag(text, "--model") || hasCliFlag(text, "-m") || fallbackCaps,
    supportsEffort: hasCliFlag(text, "--config") || hasCliFlag(text, "-c") || fallbackCaps,
    supportsOutputLastMessage:
      hasCliFlag(text, "--output-last-message") || hasCliFlag(text, "-o") || fallbackCaps,
  };
}

export function isGradingLikeTask(task, parsed) {
  if (parsed && typeof parsed === "object") {
    const taskType = String(parsed.task_type || parsed.type || "")
      .trim()
      .toLowerCase();
    if (GRADING_TASK_TYPES.has(taskType)) return true;
    if (
      parsed.rubric !== undefined ||
      parsed.output_schema !== undefined ||
      parsed.criteria !== undefined
    ) {
      return true;
    }
    // 若任务显式指定了项目 cwd 且非结构化判分载荷，则不误判为 minimal
    if (typeof parsed.cwd === "string" && parsed.cwd.trim()) {
      return false;
    }
    const text = [task?.title, parsed.instruction, parsed.prompt]
      .filter((x) => typeof x === "string")
      .join("\n");
    return GRADING_KEYWORD_RE.test(text);
  }
  const rawText = [task?.title, task?.payload].filter((x) => typeof x === "string").join("\n");
  return GRADING_KEYWORD_RE.test(rawText);
}

export function buildPromptText(task, parsed, contextMode = "full") {
  if (parsed && typeof parsed === "object") {
    const hasStructured =
      parsed.rubric !== undefined ||
      parsed.criteria !== undefined ||
      parsed.output_schema !== undefined ||
      parsed.input !== undefined;

    if (hasStructured) {
      const parts = [];
      if (parsed.item_id !== undefined && parsed.item_id !== null && parsed.item_id !== "") {
        parts.push(`Item ID: ${String(parsed.item_id)}`);
      }
      if (typeof parsed.instruction === "string" && parsed.instruction.trim()) {
        parts.push(parsed.instruction.trim());
      } else if (typeof parsed.prompt === "string" && parsed.prompt.trim()) {
        parts.push(parsed.prompt.trim());
      }
      const rubric = parsed.rubric ?? parsed.criteria;
      if (rubric !== undefined && rubric !== null && rubric !== "") {
        parts.push(
          `Rubric:\n${typeof rubric === "string" ? rubric.trim() : JSON.stringify(rubric)}`
        );
      }
      if (
        parsed.output_schema !== undefined &&
        parsed.output_schema !== null &&
        parsed.output_schema !== ""
      ) {
        parts.push(
          `Output Schema:\n${
            typeof parsed.output_schema === "string"
              ? parsed.output_schema.trim()
              : JSON.stringify(parsed.output_schema)
          }`
        );
      }
      if (parsed.input !== undefined && parsed.input !== null) {
        parts.push(
          `Input:\n${typeof parsed.input === "string" ? parsed.input : JSON.stringify(parsed.input)}`
        );
      }
      if (parts.length > 0) return parts.join("\n\n");
    }

    if (typeof parsed.instruction === "string" && parsed.instruction.trim()) {
      return parsed.instruction;
    }
    if (typeof parsed.prompt === "string" && parsed.prompt.trim()) {
      return parsed.prompt;
    }
  }

  if (contextMode === "minimal" && task?.payload && typeof task.payload === "string") {
    return task.payload;
  }
  return task?.payload ? `${task.title}\n\n${task.payload}` : String(task?.title || "");
}

export function resolveTaskExecutionPlan(task, options = {}) {
  let parsed = null;
  if (typeof task?.payload === "string" && task.payload.trim()) {
    try {
      const maybeObj = JSON.parse(task.payload);
      if (maybeObj && typeof maybeObj === "object" && !Array.isArray(maybeObj)) {
        parsed = maybeObj;
      }
    } catch {
      parsed = null;
    }
  } else if (task?.payload && typeof task.payload === "object") {
    parsed = task.payload;
  }

  const rawEngine = String(
    parsed?.engine || parsed?.runner || options.defaultEngine || "claude"
  )
    .trim()
    .toLowerCase();
  const engine = rawEngine === "codex" ? "codex" : "claude";

  const rawMode =
    typeof parsed?.context_mode === "string" ? parsed.context_mode.trim().toLowerCase() : "";
  let contextMode = "full";
  let contextModeReason = "default";
  if (rawMode === "minimal" || rawMode === "lean") {
    contextMode = "minimal";
    contextModeReason = "explicit";
  } else if (rawMode === "full" || rawMode === "standard" || rawMode === "default") {
    contextMode = "full";
    contextModeReason = "explicit";
  } else if (isGradingLikeTask(task, parsed)) {
    contextMode = "minimal";
    contextModeReason = "auto_grading";
  }

  const promptText = buildPromptText(task, parsed, contextMode);
  const customSystemPrompt =
    typeof parsed?.system_prompt === "string" && parsed.system_prompt.trim()
      ? parsed.system_prompt.trim()
      : typeof parsed?.systemPrompt === "string" && parsed.systemPrompt.trim()
      ? parsed.systemPrompt.trim()
      : null;
  const systemPrompt =
    contextMode === "minimal" ? customSystemPrompt || DEFAULT_MINIMAL_SYSTEM_PROMPT : customSystemPrompt;

  const model = parsed?.model ? String(parsed.model) : null;
  const effort = parsed?.thinking_effort || parsed?.effort ? String(parsed.thinking_effort || parsed.effort) : null;

  // minimal 模式下绝不继承父仓库或 payload.cwd，统一在独立空临时目录运行
  const requestedCwd =
    contextMode === "minimal"
      ? null
      : typeof parsed?.cwd === "string" && parsed.cwd.trim()
      ? parsed.cwd.trim()
      : options.defaultCwd || process.cwd();

  const inputChars = promptText.length;
  const estTokens = estimateTokens(promptText);
  const warnChars = parsePositiveInt(
    options.warnChars ?? process.env.MB_MINIMAL_WARN_CHARS,
    DEFAULT_MINIMAL_WARN_CHARS
  );
  const oversizeWarn = contextMode === "minimal" && inputChars > warnChars;

  return {
    taskId: String(task?.id || "adhoc"),
    engine,
    contextMode,
    contextModeReason,
    systemPrompt,
    promptText,
    requestedCwd,
    model,
    effort,
    inputChars,
    estTokens,
    oversizeWarn,
  };
}

export function buildClaudeArgs(caps, prompt, options = {}) {
  const isMinimal = options.contextMode === "minimal";
  const args = ["-p"];
  const isolationFlags = [];

  if (caps.supportsOutputFormat) {
    args.push("--output-format", "text");
  }

  let effectivePrompt = prompt;
  if (isMinimal) {
    if (caps.supportsSettingSources) {
      args.push("--setting-sources", "");
      isolationFlags.push("--setting-sources");
    }
    if (caps.supportsStrictMcpConfig) {
      args.push("--strict-mcp-config");
      isolationFlags.push("--strict-mcp-config");
    }
    if (caps.supportsTools) {
      args.push("--tools", "");
      isolationFlags.push("--tools");
    }
    if (caps.supportsNoSessionPersistence) {
      args.push("--no-session-persistence");
      isolationFlags.push("--no-session-persistence");
    }
    if (caps.supportsDisableSlashCommands) {
      args.push("--disable-slash-commands");
      isolationFlags.push("--disable-slash-commands");
    }
    const sysPrompt = options.systemPrompt || DEFAULT_MINIMAL_SYSTEM_PROMPT;
    if (caps.supportsSystemPrompt) {
      args.push("--system-prompt", sysPrompt);
      isolationFlags.push("--system-prompt");
    } else if (caps.supportsAppendSystemPrompt) {
      args.push("--append-system-prompt", sysPrompt);
      isolationFlags.push("--append-system-prompt");
    } else {
      effectivePrompt = `System: ${sysPrompt}\n\n${prompt}`;
    }
  } else if (options.systemPrompt) {
    if (caps.supportsSystemPrompt) {
      args.push("--system-prompt", options.systemPrompt);
    } else if (caps.supportsAppendSystemPrompt) {
      args.push("--append-system-prompt", options.systemPrompt);
    }
  }

  const applied = { model: null, effort: null, isolationFlags };
  if (options.model && caps.supportsModel) {
    args.push("--model", String(options.model));
    applied.model = String(options.model);
  }
  if (options.effort && caps.supportsEffort) {
    args.push("--effort", String(options.effort));
    applied.effort = String(options.effort);
  }
  if (effectivePrompt.startsWith("-")) {
    args.push("--");
  }
  args.push(effectivePrompt);
  return { args, effectivePrompt, applied };
}

export function buildCodexArgs(caps, prompt, options = {}) {
  const isMinimal = options.contextMode === "minimal";
  const args = ["exec"];
  const isolationFlags = [];

  if (isMinimal) {
    if (caps.supportsEphemeral) {
      args.push("--ephemeral");
      isolationFlags.push("--ephemeral");
    }
    if (caps.supportsSkipGitRepoCheck) {
      args.push("--skip-git-repo-check");
      isolationFlags.push("--skip-git-repo-check");
    }
    if (caps.supportsCd && options.cwd) {
      args.push("-C", options.cwd);
      isolationFlags.push("-C");
    }
    if (caps.supportsSandbox) {
      args.push("-s", "read-only");
      isolationFlags.push("-s");
    }
    args.push("-c", "analytics.enabled=false");
  } else {
    if (caps.supportsSkipGitRepoCheck) {
      args.push("--skip-git-repo-check");
    }
    if (caps.supportsCd && options.cwd) {
      args.push("-C", options.cwd);
    }
    if (caps.supportsSandbox && options.sandbox) {
      args.push("-s", String(options.sandbox));
    }
  }

  const applied = { model: null, effort: null, isolationFlags };
  if (options.model && caps.supportsModel) {
    args.push("-m", String(options.model));
    applied.model = String(options.model);
  }
  if (options.effort && caps.supportsEffort !== false) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(String(options.effort))}`);
    applied.effort = String(options.effort);
  }
  if (options.outputFile) {
    args.push("-o", options.outputFile);
  }

  const sysPrompt = isMinimal
    ? options.systemPrompt || DEFAULT_MINIMAL_SYSTEM_PROMPT
    : options.systemPrompt || null;
  const effectivePrompt = sysPrompt ? `System: ${sysPrompt}\n\n${prompt}` : prompt;
  if (effectivePrompt.startsWith("-")) {
    args.push("--");
  }
  args.push(effectivePrompt);
  return { args, effectivePrompt, applied };
}

function spawnRunnerProcess(bin, args, cwd, timeoutMs, label, extraEnv = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, ...extraEnv };
    if (cwd) env.PWD = cwd;

    const child = spawn(bin, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });

    const MAX_BYTES = 120 * 1024;
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (stdout.length < MAX_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_BYTES) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message, stdout, stderr });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          ok: false,
          error: `${label} execution timed out after ${Math.round(timeoutMs / 1000)}s`,
          stdout,
          stderr,
        });
        return;
      }
      resolve({
        ok: code === 0,
        error: code === 0 ? null : stderr.trim() || `${label} exited with code ${code}`,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

export async function runClaudeTask(claudeBin, caps, prompt, options = {}) {
  const isMinimal = options.contextMode === "minimal";
  const isolatedDir = isMinimal ? createIsolatedTaskDir(options.taskId || "task") : null;
  const runCwd = isolatedDir || options.cwd || process.cwd();
  try {
    const { args, applied } = buildClaudeArgs(caps, prompt, { ...options, cwd: runCwd });
    const res = await spawnRunnerProcess(
      claudeBin,
      args,
      runCwd,
      options.timeoutMs || 600_000,
      "Claude"
    );
    return { ...res, applied, args, cwd: runCwd };
  } finally {
    if (isolatedDir) {
      try {
        fs.rmSync(isolatedDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

function buildMinimalCodexConfigToml(realConfigPath) {
  if (!fs.existsSync(realConfigPath)) {
    return "# minimal isolated codex home (no mcp_servers, no skills, no memories)\n";
  }
  try {
    const lines = fs.readFileSync(realConfigPath, "utf8").split(/\r?\n/);
    const kept = ["# minimal isolated codex home"];
    let section = "";
    const keepSection = (sec) =>
      sec === "" ||
      sec.startsWith("model_providers") ||
      sec.startsWith("otel") === false && sec === "features";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
      if (secMatch) {
        section = secMatch[1].trim();
        if (section.startsWith("model_providers")) {
          kept.push(line);
        }
        continue;
      }
      if (section === "") {
        // 仅保留与认证/模型路由相关的顶层标量，剥离 instructions/memories/skills 等
        if (
          /^(model_provider|chatgpt_base_url|openai_base_url|base_url|preferred_auth_method)\s*=/.test(
            trimmed
          )
        ) {
          kept.push(line);
        }
      } else if (section.startsWith("model_providers")) {
        kept.push(line);
      }
    }
    return kept.join("\n") + "\n";
  } catch {
    return "# minimal isolated codex home\n";
  }
}

export function createCleanCodexHome(_taskId = "task", realCodexHomeOverride) {
  const realHome =
    realCodexHomeOverride || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  // 复用持久化纯净 CODEX_HOME，既彻底剥离 AGENTS.md/MCP/Skills/Memories，又避免每次首启重复下载 ~27MB 插件包
  const cleanHome = path.join(CONFIG_DIR, "clean-codex-home");
  fs.mkdirSync(cleanHome, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(cleanHome, 0o700);
  } catch {}

  const realAuth = path.join(realHome, "auth.json");
  const targetAuth = path.join(cleanHome, "auth.json");
  if (fs.existsSync(realAuth)) {
    try {
      try {
        fs.unlinkSync(targetAuth);
      } catch {}
      fs.symlinkSync(realAuth, targetAuth);
    } catch {
      fs.copyFileSync(realAuth, targetAuth);
      try {
        fs.chmodSync(targetAuth, 0o600);
      } catch {}
    }
  }

  const minimalToml = buildMinimalCodexConfigToml(path.join(realHome, "config.toml"));
  fs.writeFileSync(path.join(cleanHome, "config.toml"), minimalToml, { mode: 0o600 });
  return cleanHome;
}

export async function runCodexTask(codexBin, caps, prompt, options = {}) {
  const isMinimal = options.contextMode === "minimal";
  const isolatedDir = isMinimal ? createIsolatedTaskDir(options.taskId || "task") : null;
  const runCwd = isolatedDir || options.cwd || process.cwd();
  const cleanCodexHome = isMinimal
    ? createCleanCodexHome(options.taskId || "task", options.realCodexHome)
    : null;
  const outputFile =
    options.outputFile ??
    (caps.supportsOutputLastMessage
      ? path.join(
          os.tmpdir(),
          `mb-codex-last-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`
        )
      : undefined);
  try {
    const { args, applied } = buildCodexArgs(caps, prompt, {
      ...options,
      cwd: runCwd,
      outputFile,
    });
    const res = await spawnRunnerProcess(
      codexBin,
      args,
      runCwd,
      options.timeoutMs || 600_000,
      "Codex",
      cleanCodexHome ? { CODEX_HOME: cleanCodexHome, CODEX_CUA: "1" } : {}
    );
    let finalStdout = res.stdout;
    if (outputFile && fs.existsSync(outputFile)) {
      try {
        const lastMsg = fs.readFileSync(outputFile, "utf8").trim();
        if (lastMsg) finalStdout = lastMsg;
      } catch {}
    }
    return {
      ...res,
      stdout: finalStdout,
      applied,
      args,
      cwd: runCwd,
      codexHome: cleanCodexHome,
    };
  } finally {
    if (outputFile) {
      try {
        fs.unlinkSync(outputFile);
      } catch {}
    }
    if (isolatedDir) {
      try {
        fs.rmSync(isolatedDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function formatTaskMetaHeader(plan, execRes, hostname = os.hostname()) {
  const parts = [
    `worker=${hostname}`,
    `engine=${plan.engine}`,
    `context_mode=${plan.contextMode}`,
    `context_source=${plan.contextModeReason}`,
    `input_chars=${plan.inputChars}`,
    `est_tokens=${plan.estTokens}`,
    `isolated_cwd=${plan.contextMode === "minimal" ? "tmp" : "none"}`,
    ...(execRes?.codexHome ? ["isolated_codex_home=tmp"] : []),
    `model_requested=${plan.model ?? "default"}`,
    `model_applied=${execRes?.applied?.model ?? "default"}`,
    `effort_requested=${plan.effort ?? "default"}`,
    `effort_applied=${execRes?.applied?.effort ?? "default"}`,
  ];
  if (plan.oversizeWarn) {
    parts.push("oversize_warn=true");
  }
  return `[${parts.join(" ")}]`;
}

export async function executeClaimedTask(task, runtime) {
  const plan = resolveTaskExecutionPlan(task, {
    defaultEngine: runtime.defaultEngine || "claude",
    defaultCwd: runtime.defaultCwd || process.cwd(),
    warnChars: runtime.warnChars,
  });

  if (plan.engine === "codex") {
    const codexBin = runtime.codexBin || "codex";
    const codexCaps = runtime.codexCaps || probeCodexCli(codexBin);
    if (!codexCaps.available) {
      return {
        ok: false,
        plan,
        execRes: null,
        metaHeader: formatTaskMetaHeader(plan, null, runtime.hostname),
        error: `Codex CLI '${codexBin}' not found or unavailable on worker machine`,
        finalResult: null,
      };
    }
    const execRes = await runCodexTask(codexBin, codexCaps, plan.promptText, {
      taskId: plan.taskId,
      contextMode: plan.contextMode,
      systemPrompt: plan.systemPrompt,
      model: plan.model,
      effort: plan.effort,
      sandbox: runtime.codexSandbox,
      cwd: plan.requestedCwd,
      timeoutMs: runtime.timeoutMs || 600_000,
    });
    const metaHeader = formatTaskMetaHeader(plan, execRes, runtime.hostname);
    return {
      ok: execRes.ok,
      plan,
      execRes,
      metaHeader,
      error: execRes.ok ? null : `${metaHeader} ${execRes.error}`,
      finalResult: execRes.ok ? `${metaHeader}\n${execRes.stdout}` : execRes.stdout || null,
    };
  }

  const claudeBin = runtime.claudeBin || "claude";
  const claudeCaps = runtime.claudeCaps || probeClaudeCli(claudeBin);
  if (!claudeCaps.available) {
    return {
      ok: false,
      plan,
      execRes: null,
      metaHeader: formatTaskMetaHeader(plan, null, runtime.hostname),
      error: `Claude CLI '${claudeBin}' not found on worker machine`,
      finalResult: null,
    };
  }
  const execRes = await runClaudeTask(claudeBin, claudeCaps, plan.promptText, {
    taskId: plan.taskId,
    contextMode: plan.contextMode,
    systemPrompt: plan.systemPrompt,
    model: plan.model,
    effort: plan.effort,
    cwd: plan.requestedCwd,
    timeoutMs: runtime.timeoutMs || 600_000,
  });
  const metaHeader = formatTaskMetaHeader(plan, execRes, runtime.hostname);
  return {
    ok: execRes.ok,
    plan,
    execRes,
    metaHeader,
    error: execRes.ok ? null : `${metaHeader} ${execRes.error}`,
    finalResult: execRes.ok ? `${metaHeader}\n${execRes.stdout}` : execRes.stdout || null,
  };
}

export function validateMinimalPayload(payloadObj, rawPayloadStr, options = {}) {
  const warnChars = parsePositiveInt(
    options.warnChars ?? process.env.MB_MINIMAL_WARN_CHARS,
    DEFAULT_MINIMAL_WARN_CHARS
  );
  const maxChars = parsePositiveInt(
    options.maxChars ?? process.env.MB_MINIMAL_MAX_CHARS,
    DEFAULT_MINIMAL_MAX_CHARS
  );
  const maxTokens = parsePositiveInt(options.maxTokens ?? process.env.MB_MINIMAL_MAX_TOKENS, 0);
  const allowOversize = Boolean(options.allowOversize);

  const rawStr =
    typeof rawPayloadStr === "string" ? rawPayloadStr : JSON.stringify(payloadObj ?? {});
  const promptText =
    payloadObj && typeof payloadObj === "object"
      ? buildPromptText({ title: options.title || "", payload: rawStr }, payloadObj, "minimal")
      : rawStr;

  const payloadChars = rawStr.length;
  const promptChars = promptText.length;
  const estTokens = estimateTokens(promptText);
  const errors = [];
  const warnings = [];

  if (payloadObj && typeof payloadObj === "object") {
    for (const key of MINIMAL_BLOAT_KEYS) {
      const val = payloadObj[key];
      const hasVal = Array.isArray(val) ? val.length > 0 : Boolean(val);
      if (hasVal) {
        const msg = `Minimal context guard: forbidden conversation/history field '${key}' detected. Pass only the single grading item + rubric + output_schema.`;
        if (allowOversize) warnings.push(msg);
        else errors.push(msg);
      }
    }
    for (const key of MINIMAL_PATH_KEYS) {
      const val = payloadObj[key];
      if (typeof val === "string" ? val.trim().length > 0 : Boolean(val)) {
        const msg = `Minimal context guard: repository/path field '${key}' is not allowed in minimal mode (worker isolates to empty temp dir).`;
        if (allowOversize) warnings.push(msg);
        else errors.push(msg);
      }
    }
  }

  if (payloadChars > maxChars) {
    const msg = `Minimal context size guard: payload is ${payloadChars} chars (~${estTokens} est tokens), exceeding max limit ${maxChars} chars. Trim input/rubric, split with 'mb task batch-grade', or pass --max-chars / --allow-oversize.`;
    if (allowOversize) warnings.push(msg);
    else errors.push(msg);
  } else if (payloadChars > warnChars) {
    warnings.push(
      `Minimal context warning: payload is ${payloadChars} chars (~${estTokens} est tokens), above warn threshold ${warnChars} chars.`
    );
  }

  if (maxTokens > 0 && estTokens > maxTokens) {
    const msg = `Minimal context token guard: estimated ${estTokens} tokens exceeds max_tokens=${maxTokens}.`;
    if (allowOversize) warnings.push(msg);
    else errors.push(msg);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: { payloadChars, promptChars, estTokens, warnChars, maxChars },
  };
}

export function buildLeanTaskPayload(params) {
  const {
    rubric,
    input,
    outputSchema,
    instruction,
    itemId,
    model,
    effort,
    engine,
    systemPrompt,
    title,
    warnChars,
    maxChars,
    maxTokens,
    allowOversize,
  } = params;

  if (rubric === undefined || rubric === null || String(rubric).trim() === "") {
    throw new Error("Missing rubric: minimal grading task requires non-empty rubric.");
  }
  if (input === undefined || input === null || (typeof input === "string" && input.trim() === "")) {
    throw new Error("Missing input: minimal grading task requires single-item input.");
  }

  const payloadObj = {
    context_mode: "minimal",
    task_type: "grading",
  };
  if (itemId !== undefined && itemId !== null && String(itemId).trim() !== "") {
    payloadObj.item_id = String(itemId);
  }
  if (typeof instruction === "string" && instruction.trim()) {
    payloadObj.instruction = instruction.trim();
  }
  payloadObj.rubric = typeof rubric === "string" ? rubric.trim() : rubric;
  payloadObj.output_schema =
    outputSchema !== undefined && outputSchema !== null && outputSchema !== ""
      ? outputSchema
      : DEFAULT_LEAN_OUTPUT_SCHEMA;
  payloadObj.input = input;

  if (typeof systemPrompt === "string" && systemPrompt.trim()) {
    payloadObj.system_prompt = systemPrompt.trim();
  }
  if (typeof model === "string" && model.trim()) {
    payloadObj.model = model.trim();
  }
  if (typeof effort === "string" && effort.trim()) {
    payloadObj.thinking_effort = effort.trim();
  }
  if (typeof engine === "string" && engine.trim()) {
    payloadObj.engine = engine.trim().toLowerCase();
  }

  const payloadStr = JSON.stringify(payloadObj);
  const validation = validateMinimalPayload(payloadObj, payloadStr, {
    title,
    warnChars,
    maxChars,
    maxTokens,
    allowOversize,
  });
  if (!validation.ok) {
    throw new Error(validation.errors.join("\n"));
  }
  return { payloadObj, payloadStr, validation };
}

export function parseBatchItemsText(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) {
    throw new Error("Batch items input is empty.");
  }
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return { items: parsed, sharedRubric: undefined, sharedSchema: undefined };
      }
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.items)) {
        return {
          items: parsed.items,
          sharedRubric: parsed.rubric ?? parsed.criteria,
          sharedSchema: parsed.output_schema,
        };
      }
    } catch {
      // Fall through to JSONL parsing for `{...}\n{...}` inputs
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const items = lines.map((line, idx) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`Invalid JSONL at line ${idx + 1}: ${err.message}`);
    }
  });
  return { items, sharedRubric: undefined, sharedSchema: undefined };
}

const BATCH_ITEM_CONTROL_KEYS = new Set([
  "id",
  "item_id",
  "title",
  "rubric",
  "criteria",
  "output_schema",
  "instruction",
  "model",
  "thinking_effort",
  "effort",
  "engine",
  "priority",
  "system_prompt",
]);

export function buildBatchGradeTasks(params) {
  const {
    toMachineId = null,
    titlePrefix = "判分",
    items,
    rubric,
    outputSchema,
    instruction,
    model,
    effort,
    engine,
    priority = 0,
    systemPrompt,
    warnChars,
    maxChars,
    maxTokens,
    allowOversize,
  } = params;

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("No grading items found to split.");
  }

  const tasks = [];
  const warnings = [];
  let totalChars = 0;
  let totalEstTokens = 0;

  for (let i = 0; i < items.length; i++) {
    const rawItem = items[i];
    const isObj = rawItem && typeof rawItem === "object" && !Array.isArray(rawItem);
    const itemId = isObj
      ? String(rawItem.id ?? rawItem.item_id ?? i + 1)
      : String(i + 1);

    let itemInput;
    if (!isObj) {
      itemInput = rawItem;
    } else if (rawItem.input !== undefined) {
      itemInput = rawItem.input;
    } else {
      const stripped = {};
      for (const [k, v] of Object.entries(rawItem)) {
        if (!BATCH_ITEM_CONTROL_KEYS.has(k)) stripped[k] = v;
      }
      itemInput = Object.keys(stripped).length > 0 ? stripped : rawItem;
    }

    const itemRubric = (isObj ? rawItem.rubric ?? rawItem.criteria : undefined) ?? rubric;
    const itemSchema = (isObj ? rawItem.output_schema : undefined) ?? outputSchema;
    const itemTitle =
      isObj && typeof rawItem.title === "string" && rawItem.title.trim()
        ? rawItem.title.trim()
        : `${titlePrefix} [${i + 1}/${items.length}] (${itemId})`;

    const built = buildLeanTaskPayload({
      rubric: itemRubric,
      input: itemInput,
      outputSchema: itemSchema,
      instruction: (isObj ? rawItem.instruction : undefined) ?? instruction,
      itemId,
      model: (isObj ? rawItem.model : undefined) ?? model,
      effort: (isObj ? rawItem.thinking_effort ?? rawItem.effort : undefined) ?? effort,
      engine: (isObj ? rawItem.engine : undefined) ?? engine,
      systemPrompt: (isObj ? rawItem.system_prompt : undefined) ?? systemPrompt,
      title: itemTitle,
      warnChars,
      maxChars,
      maxTokens,
      allowOversize,
    });

    totalChars += built.validation.stats.payloadChars;
    totalEstTokens += built.validation.stats.estTokens;
    for (const w of built.validation.warnings) {
      warnings.push(`[item ${itemId}] ${w}`);
    }

    tasks.push({
      item_id: itemId,
      to_machine_id: toMachineId === "any" ? null : toMachineId,
      title: itemTitle,
      payload: built.payloadStr,
      payloadObj: built.payloadObj,
      priority:
        isObj && Number.isFinite(Number(rawItem.priority)) ? Number(rawItem.priority) : priority,
      stats: built.validation.stats,
    });
  }

  return { tasks, totalChars, totalEstTokens, warnings };
}

function clampPct(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(0, Math.min(100, num));
  return Math.round(clamped * 100) / 100;
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string") {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e12 ? asNum : asNum * 1000;
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function formatWindowMinutesLabel(windowMinutes, fallback = "") {
  const mins = Number(windowMinutes);
  if (!Number.isFinite(mins) || mins <= 0) return fallback;
  if (mins === 300) return "5h";
  if (mins === 1440) return "daily";
  if (mins === 10080) return "weekly";
  if (mins % 60 === 0 && mins < 1440) return `${mins / 60}h`;
  return `${mins}m`;
}

export function normalizeCliQuotaEntry(raw, defaultProvider = "codex", nowMs = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  const providerRaw =
    typeof raw.provider === "string" && raw.provider.trim()
      ? raw.provider.trim().toLowerCase()
      : defaultProvider;

  let remainingPct =
    raw.remaining_pct !== undefined && raw.remaining_pct !== null
      ? clampPct(raw.remaining_pct)
      : raw.remainingPct !== undefined && raw.remainingPct !== null
      ? clampPct(raw.remainingPct)
      : null;

  let usedPct =
    raw.used_pct !== undefined && raw.used_pct !== null
      ? clampPct(raw.used_pct)
      : raw.usedPct !== undefined && raw.usedPct !== null
      ? clampPct(raw.usedPct)
      : raw.used_percent !== undefined && raw.used_percent !== null
      ? clampPct(raw.used_percent)
      : null;

  if (remainingPct !== null && usedPct === null) {
    usedPct = clampPct(100 - remainingPct);
  } else if (usedPct !== null && remainingPct === null) {
    remainingPct = clampPct(100 - usedPct);
  }

  const rawStatus =
    typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "";
  let status =
    rawStatus === "ok" || rawStatus === "low" || rawStatus === "exhausted"
      ? rawStatus
      : null;

  if (remainingPct === null && usedPct === null) {
    if (status === "exhausted") {
      remainingPct = 0;
      usedPct = 100;
    } else {
      return null;
    }
  }

  if (!status) {
    status = remainingPct <= 0 ? "exhausted" : remainingPct <= 20 ? "low" : "ok";
  }

  const resetMs = parseTimestampMs(raw.reset_at ?? raw.resets_at ?? raw.resetAt);
  const reportedMs = parseTimestampMs(raw.reported_at ?? raw.reportedAt) ?? nowMs;
  const windowLabel =
    typeof raw.window_label === "string" && raw.window_label.trim()
      ? raw.window_label.trim()
      : typeof raw.windowLabel === "string" && raw.windowLabel.trim()
      ? raw.windowLabel.trim()
      : formatWindowMinutesLabel(raw.window_minutes ?? raw.windowMinutes, "");

  return {
    provider: providerRaw,
    remaining_pct: remainingPct,
    used_pct: usedPct,
    window_label: windowLabel,
    reset_at: resetMs ? new Date(resetMs).toISOString() : null,
    status,
    reported_at: new Date(reportedMs).toISOString(),
  };
}

export function normalizeCliQuotaPayload(parsed, defaultProvider = "codex", nowMs = Date.now()) {
  if (!parsed) return [];
  if (Array.isArray(parsed)) {
    return parsed
      .map((item) => normalizeCliQuotaEntry(item, defaultProvider, nowMs))
      .filter(Boolean);
  }
  if (typeof parsed === "object") {
    if (Array.isArray(parsed.quotas)) {
      return parsed.quotas
        .map((item) => normalizeCliQuotaEntry(item, defaultProvider, nowMs))
        .filter(Boolean);
    }
    if (parsed.quota && typeof parsed.quota === "object") {
      const one = normalizeCliQuotaEntry(parsed.quota, defaultProvider, nowMs);
      return one ? [one] : [];
    }
    const direct = normalizeCliQuotaEntry(parsed, defaultProvider, nowMs);
    return direct ? [direct] : [];
  }
  return [];
}

/**
 * 解析 Codex rollout-*.jsonl 中的最新 token_count.rate_limits 事件。
 * 若窗口 resets_at 已过期（<= nowMs），说明限流窗口已重置，自动回算为 100% 可用。
 */
export function parseCodexRolloutContent(content, nowMs = Date.now()) {
  if (!content || typeof content !== "string") return null;
  const lines = content.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || !line.includes("rate_limits")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const rateLimits =
      obj?.type === "event_msg" && obj?.payload?.type === "token_count"
        ? obj.payload.rate_limits
        : obj?.rate_limits;
    if (!rateLimits || typeof rateLimits !== "object") continue;

    const candidates = [];
    for (const [key, fallbackLabel] of [
      ["primary", "5h"],
      ["secondary", "weekly"],
    ]) {
      const w = rateLimits[key];
      if (!w || typeof w !== "object") continue;
      const resetsMs = parseTimestampMs(w.resets_at ?? w.reset_at);
      const expired = resetsMs !== null && resetsMs <= nowMs;
      let usedPct = expired ? 0 : clampPct(w.used_percent ?? w.used_pct);
      let remainingPct =
        usedPct !== null
          ? clampPct(100 - usedPct)
          : expired
          ? 100
          : clampPct(w.remaining_pct);
      if (remainingPct === null && usedPct === null) continue;
      if (usedPct === null) usedPct = clampPct(100 - remainingPct);

      if (!expired && rateLimits.rate_limit_reached_type) {
        remainingPct = 0;
        usedPct = 100;
      }

      const windowMinutes = Number(w.window_minutes);
      candidates.push({
        provider: "codex",
        remaining_pct: remainingPct,
        used_pct: usedPct,
        window_label: formatWindowMinutesLabel(windowMinutes, fallbackLabel),
        window_minutes: Number.isFinite(windowMinutes) ? windowMinutes : 999999,
        reset_at: resetsMs ? new Date(resetsMs).toISOString() : null,
        status: remainingPct <= 0 ? "exhausted" : remainingPct <= 20 ? "low" : "ok",
        reported_at: new Date(nowMs).toISOString(),
      });
    }

    if (candidates.length === 0) continue;
    candidates.sort((a, b) => {
      if (a.remaining_pct !== b.remaining_pct) return a.remaining_pct - b.remaining_pct;
      return a.window_minutes - b.window_minutes;
    });
    const best = candidates[0];
    return {
      provider: best.provider,
      remaining_pct: best.remaining_pct,
      used_pct: best.used_pct,
      window_label: best.window_label,
      reset_at: best.reset_at,
      status: best.status,
      reported_at: best.reported_at,
    };
  }
  return null;
}

function readTailText(filePath, maxBytes = 512 * 1024) {
  const stat = fs.statSync(filePath);
  const size = stat.size;
  if (size <= maxBytes) {
    return fs.readFileSync(filePath, "utf8");
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, start);
    const text = buf.toString("utf8");
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

export function readBuiltinCodexQuota(codexHomeOverride, nowMs = Date.now()) {
  const codexHome =
    codexHomeOverride || process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const sessionsDir = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsDir)) return null;

  const listDirsDesc = (dir) => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
    } catch {
      return [];
    }
  };

  let inspectedFiles = 0;
  const MAX_FILES = 12;

  for (const year of listDirsDesc(sessionsDir)) {
    const yearDir = path.join(sessionsDir, year);
    for (const month of listDirsDesc(yearDir)) {
      const monthDir = path.join(yearDir, month);
      for (const day of listDirsDesc(monthDir)) {
        const dayDir = path.join(monthDir, day);
        let files = [];
        try {
          files = fs
            .readdirSync(dayDir)
            .filter((f) => f.endsWith(".jsonl"))
            .sort()
            .reverse();
        } catch {
          files = [];
        }
        for (const f of files) {
          inspectedFiles++;
          const fullPath = path.join(dayDir, f);
          try {
            const tail = readTailText(fullPath);
            const parsed = parseCodexRolloutContent(tail, nowMs);
            if (parsed) return parsed;
          } catch {
            // 忽略无法读取的单个会话文件
          }
          if (inspectedFiles >= MAX_FILES) return null;
        }
      }
    }
  }
  return null;
}

export function runQuotaCommand(quotaCmd, defaultProvider = "codex", nowMs = Date.now()) {
  const res = spawnSync(quotaCmd, {
    shell: true,
    encoding: "utf8",
    timeout: 15000,
    env: process.env,
  });
  if (res.error) {
    throw new Error(`quota-cmd failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `quota-cmd exited with code ${res.status}: ${(res.stderr || res.stdout || "").trim()}`
    );
  }
  const stdout = (res.stdout || "").trim();
  if (!stdout) return [];
  const parsed = JSON.parse(stdout);
  return normalizeCliQuotaPayload(parsed, defaultProvider, nowMs);
}

export function collectQuotaTelemetry({
  execEngine = "claude",
  quotaCmd = "",
  codexHome,
  nowMs = Date.now(),
  onWarn,
} = {}) {
  if (quotaCmd && quotaCmd.trim()) {
    try {
      return runQuotaCommand(quotaCmd, execEngine, nowMs);
    } catch (err) {
      if (onWarn) onWarn(err.message);
      return [];
    }
  }
  if (execEngine === "codex") {
    const codexQuota = readBuiltinCodexQuota(codexHome, nowMs);
    return codexQuota ? [codexQuota] : [];
  }
  return [];
}

async function runWorkerLoop(args) {
  const { flags } = parseFlags(args);
  if (flags.daemon) {
    await startWorkerDaemon(args);
    return;
  }

  const intervalMs = Math.max(Number(flags.interval || 5), 2) * 1000;
  const timeoutMs = Math.max(Number(flags["timeout-sec"] || 600), 30) * 1000;
  const quotaIntervalMs = Math.max(Number(flags["quota-interval"] || 60), 5) * 1000;
  const claudeBin = typeof flags["claude-bin"] === "string" ? flags["claude-bin"] : "claude";
  const codexBin = typeof flags["codex-bin"] === "string" ? flags["codex-bin"] : "codex";
  const codexSandbox =
    typeof flags["codex-sandbox"] === "string" ? flags["codex-sandbox"] : "workspace-write";
  const quotaCmd =
    typeof flags["quota-cmd"] === "string"
      ? flags["quota-cmd"]
      : process.env.MB_QUOTA_CMD || "";

  const rawExec =
    typeof flags.exec === "string"
      ? flags.exec
      : typeof flags.engine === "string"
      ? flags.engine
      : process.env.MB_EXEC || process.env.MB_ENGINE || "claude";
  const defaultEngine = rawExec.trim().toLowerCase();
  if (defaultEngine !== "claude" && defaultEngine !== "codex") {
    console.error(`错误: 无效的执行引擎 '${rawExec}'，仅支持 claude 或 codex。`);
    process.exit(1);
  }

  // 每次启动时重新读最新配置，避免旧变量缓存
  const cfg = loadSavedConfig();
  const hubUrl = (process.env.MB_URL || cfg.url || "").replace(/\/+$/, "");
  const apiKey = process.env.MB_KEY || cfg.key || "";
  if (!hubUrl || !apiKey) {
    console.error("错误: worker 启动失败，未找到 MB_URL/MB_KEY 或 ~/.machine-board/config.json");
    process.exit(1);
  }

  const claudeCaps = probeClaudeCli(claudeBin);
  const codexCaps =
    defaultEngine === "codex" || typeof flags["codex-bin"] === "string"
      ? probeCodexCli(codexBin)
      : null;
  const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
  log(
    `worker started pid=${process.pid} interval=${intervalMs}ms quota_interval=${quotaIntervalMs}ms exec=${defaultEngine} claude=${claudeBin} codex=${codexBin} quota_cmd=${quotaCmd ? "yes" : "auto"}`
  );

  let lastHeartbeat = 0;
  let lastGateLogKey = null;

  const logGateTransition = (gate) => {
    if (!gate) return;
    if (gate.blocked) {
      const key = `blocked:${gate.reason}:${gate.remaining_pct}:${gate.reset_at}`;
      if (lastGateLogKey !== key) {
        log(
          `[gate] dispatch blocked (${gate.reason}): remaining=${gate.remaining_pct ?? "-"}% reset_at=${gate.reset_at ?? "-"}`
        );
        lastGateLogKey = key;
      }
    } else if (lastGateLogKey !== null) {
      log("[gate] dispatch resumed");
      lastGateLogKey = null;
    }
  };

  const sendHeartbeat = async () => {
    try {
      const quotas = collectQuotaTelemetry({
        execEngine: defaultEngine,
        quotaCmd,
        onWarn: (msg) => log(`quota probe warning: ${msg}`),
      });

      const hbBody = {
        metadata: {
          hostname: os.hostname(),
          platform: os.platform(),
          arch: os.arch(),
          cpus: os.cpus().length,
          worker: {
            pid: process.pid,
            exec: defaultEngine,
            default_engine: defaultEngine,
            claude_available: claudeCaps.available,
            codex_available: Boolean(codexCaps?.available),
            supports_model:
              defaultEngine === "codex"
                ? Boolean(codexCaps?.supportsModel)
                : claudeCaps.supportsModel,
            supports_effort:
              defaultEngine === "codex"
                ? Boolean(codexCaps?.supportsEffort)
                : claudeCaps.supportsEffort,
            quota_probe: quotaCmd ? "custom_cmd" : defaultEngine === "codex" ? "codex_rollout" : "none",
            supports_minimal_context: Boolean(
              claudeCaps.available &&
                (claudeCaps.supportsSettingSources ||
                  claudeCaps.supportsTools ||
                  claudeCaps.supportsSystemPrompt)
            ),
            minimal_flags: {
              setting_sources: claudeCaps.supportsSettingSources,
              strict_mcp_config: claudeCaps.supportsStrictMcpConfig,
              tools: claudeCaps.supportsTools,
              system_prompt: claudeCaps.supportsSystemPrompt,
              no_session_persistence: claudeCaps.supportsNoSessionPersistence,
            },
          },
        },
        ...(quotas.length > 0 ? { quotas } : {}),
      };

      const res = await callApi("/api/machines/heartbeat", "POST", hbBody, hubUrl, apiKey);
      lastHeartbeat = Date.now();
      logGateTransition(res?.dispatch_gate);
    } catch (err) {
      log(`heartbeat error: ${err.message}`);
    }
  };

  await sendHeartbeat();

  // 常驻循环
  while (true) {
    try {
      if (Date.now() - lastHeartbeat >= quotaIntervalMs) {
        await sendHeartbeat();
      }

      const taskRes = await callApi(
        "/api/tasks?status=pending&mine=1&limit=10",
        "GET",
        undefined,
        hubUrl,
        apiKey
      );
      logGateTransition(taskRes?.dispatch_gate);
      const tasks = taskRes?.tasks || [];

      for (const task of tasks) {
        // 尝试原子认领
        const claimRes = await fetch(`${hubUrl}/api/tasks/${task.id}/claim`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
        });
        if (!claimRes.ok) {
          continue; // 已被其他节点认领或被门控拦截
        }

        log(`claimed task ${task.id}: ${task.title}`);
        await callApi(`/api/tasks/${task.id}/start`, "POST", {}, hubUrl, apiKey);

        const outcome = await executeClaimedTask(task, {
          claudeBin,
          claudeCaps,
          codexBin,
          codexCaps,
          codexSandbox,
          defaultEngine,
          timeoutMs,
          hostname: os.hostname(),
        });

        if (outcome.plan.oversizeWarn) {
          log(
            `[warn] task ${task.id} running in minimal mode with large input (${outcome.plan.inputChars} chars, ~${outcome.plan.estTokens} est tokens)`
          );
        }

        if (outcome.ok) {
          await callApi(
            `/api/tasks/${task.id}/complete`,
            "POST",
            { result: outcome.finalResult },
            hubUrl,
            apiKey
          );
          log(
            `completed task ${task.id} mode=${outcome.plan.contextMode}(${outcome.plan.contextModeReason}) (${outcome.finalResult.length} chars)`
          );
        } else {
          await callApi(
            `/api/tasks/${task.id}/fail`,
            "POST",
            {
              error: outcome.error,
              result: outcome.finalResult,
            },
            hubUrl,
            apiKey
          );
          log(`failed task ${task.id}: ${outcome.error}`);
        }

        // 任务完成后立即采集并上报最新额度，避免超出停止阈值后继续抢下一单
        await sendHeartbeat();
      }
    } catch (err) {
      log(`poll loop error: ${err.message}`);
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

function resolveFlagText(flags, valueKey, fileKey) {
  if (typeof flags[fileKey] === "string") {
    return fs.readFileSync(flags[fileKey], "utf8");
  }
  if (typeof flags[valueKey] === "string") {
    const raw = flags[valueKey];
    if (raw.startsWith("@") && raw.length > 1 && fs.existsSync(raw.slice(1))) {
      return fs.readFileSync(raw.slice(1), "utf8");
    }
    return raw;
  }
  return undefined;
}

function parseSchemaOption(rawSchema) {
  if (rawSchema === undefined) return undefined;
  const trimmed = String(rawSchema).trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

async function runWithConcurrency(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(Number(concurrency) || 5, 20));
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function waitForSingleTask(taskId, timeoutSec) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    const { tasks = [] } = await callApi("/api/tasks?status=all&limit=200");
    const found = tasks.find((t) => t.id === taskId);
    if (!found) {
      console.error(`Task not found: ${taskId}`);
      process.exit(1);
    }
    if (found.status === "done" || found.status === "failed" || found.status === "cancelled") {
      return found;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.error(`Timed out waiting for task ${taskId} after ${timeoutSec}s`);
  process.exit(1);
}

async function waitForTaskBatch(createdItems, timeoutSec) {
  if (createdItems.length > 200) {
    console.error(
      `[warn] batch size ${createdItems.length} > 200; /api/tasks?limit=200 may not track all tasks concurrently.`
    );
  }
  const deadline = Date.now() + timeoutSec * 1000;
  const targetMap = new Map(createdItems.map((it) => [it.task_id, it]));
  const latestMap = new Map();

  while (Date.now() < deadline) {
    const { tasks = [] } = await callApi("/api/tasks?status=all&limit=200");
    for (const t of tasks) {
      if (targetMap.has(t.id)) {
        latestMap.set(t.id, t);
      }
    }
    const allFinished = createdItems.every((it) => {
      const t = latestMap.get(it.task_id);
      return t && (t.status === "done" || t.status === "failed" || t.status === "cancelled");
    });
    if (allFinished) break;
    await new Promise((r) => setTimeout(r, 2000));
  }

  let done = 0;
  let failed = 0;
  let cancelled = 0;
  let pending = 0;
  const results = createdItems.map((it) => {
    const t = latestMap.get(it.task_id);
    const status = t?.status || "unknown";
    if (status === "done") done++;
    else if (status === "failed") failed++;
    else if (status === "cancelled") cancelled++;
    else pending++;
    return {
      task_id: it.task_id,
      item_id: it.item_id,
      status,
      result: t?.result ?? null,
      error: t?.error ?? null,
    };
  });

  return {
    total: createdItems.length,
    done,
    failed,
    cancelled,
    pending,
    timed_out: pending > 0,
    results,
  };
}

async function main() {
  const [, , cmd, sub, ...rest] = process.argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    return;
  }

  if (cmd === "tx") {
    const { txMain } = await import("./mb-tx.mjs");
    await txMain(process.argv.slice(3));
    return;
  }

  if (cmd === "join") {
    await handleJoin([sub, ...rest].filter((x) => x !== undefined));
    return;
  }

  if (cmd === "join-wait") {
    await handleJoinWait();
    return;
  }

  if (cmd === "worker") {
    await runWorkerLoop([sub, ...rest].filter((x) => x !== undefined));
    return;
  }

  if (cmd === "worker-status") {
    checkWorkerStatus();
    return;
  }

  if (cmd === "worker-stop") {
    stopWorkerDaemon();
    return;
  }

  if (cmd === "join-code") {
    if (sub === "rotate") {
      console.log(JSON.stringify(await callApi("/api/admin/join-code/rotate", "POST"), null, 2));
      return;
    }
    if (sub === "disable") {
      console.log(JSON.stringify(await callApi("/api/admin/join-code", "DELETE"), null, 2));
      return;
    }
    console.log(JSON.stringify(await callApi("/api/admin/join-code"), null, 2));
    return;
  }

  if (cmd === "join-requests") {
    const status = sub || "pending";
    console.log(
      JSON.stringify(
        await callApi(`/api/join/requests?status=${encodeURIComponent(status)}`),
        null,
        2
      )
    );
    return;
  }

  if (cmd === "join-approve") {
    const { flags } = parseFlags(rest);
    const body = typeof flags.id === "string" ? { machine_id: flags.id } : {};
    console.log(
      JSON.stringify(await callApi(`/api/join/requests/${sub}/approve`, "POST", body), null, 2)
    );
    return;
  }

  if (cmd === "join-reject") {
    console.log(
      JSON.stringify(await callApi(`/api/join/requests/${sub}/reject`, "POST"), null, 2)
    );
    return;
  }

  if (cmd === "whoami") {
    console.log(JSON.stringify(await callApi("/api/auth/me"), null, 2));
    return;
  }

  if (cmd === "heartbeat") {
    const { flags } = parseFlags([sub, ...rest].filter((x) => x !== undefined));
    const capabilities =
      typeof flags.caps === "string"
        ? flags.caps.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    let quotas = [];
    if (typeof flags["quota-json"] === "string") {
      try {
        quotas = normalizeCliQuotaPayload(
          JSON.parse(flags["quota-json"]),
          typeof flags.provider === "string" ? flags.provider : "codex"
        );
      } catch (err) {
        console.error(`错误: 无效的 --quota-json: ${err.message}`);
        process.exit(1);
      }
    } else if (typeof flags["quota-cmd"] === "string") {
      quotas = runQuotaCommand(
        flags["quota-cmd"],
        typeof flags.provider === "string" ? flags.provider : "codex"
      );
    } else if (flags["probe-codex"]) {
      const codexQuota = readBuiltinCodexQuota();
      if (codexQuota) quotas = [codexQuota];
    }

    console.log(
      JSON.stringify(
        await callApi("/api/machines/heartbeat", "POST", {
          ...(capabilities ? { capabilities } : {}),
          ...(quotas.length > 0 ? { quotas } : {}),
        }),
        null,
        2
      )
    );
    return;
  }

  if (cmd === "quota") {
    const { positionals, flags } = parseFlags(rest);
    if (sub === "probe") {
      const provider = typeof flags.provider === "string" ? flags.provider : "codex";
      const quotaCmd = typeof flags["quota-cmd"] === "string" ? flags["quota-cmd"] : "";
      const quotas = quotaCmd
        ? runQuotaCommand(quotaCmd, provider)
        : collectQuotaTelemetry({ execEngine: provider });
      console.log(JSON.stringify({ provider, quotas }, null, 2));
      return;
    }
    if (sub === "status") {
      const targetMachine = positionals[0];
      const data = await callApi("/api/quota/status");
      if (targetMachine) {
        const machine = (data.machines || []).find((m) => m.id === targetMachine);
        if (!machine) {
          console.error(`错误: 未找到机器 '${targetMachine}'`);
          process.exit(1);
        }
        console.log(
          JSON.stringify(
            { global_policy: data.global_policy, machine },
            null,
            2
          )
        );
        return;
      }
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (sub === "policy") {
      const target = positionals[0];
      if (!target) {
        console.error(
          '用法: mb quota policy <machine_id|global> [--stop-below <pct|inherit>] [--pause|--resume] [--reason "..."] [--until <iso|none>]'
        );
        process.exit(1);
      }
      const patch = {};
      if (flags["stop-below"] !== undefined) {
        const raw = String(flags["stop-below"]).trim().toLowerCase();
        if (raw === "inherit" || raw === "default" || raw === "null") {
          patch.stop_dispatch_below_pct = null;
        } else {
          const num = Number(raw);
          if (!Number.isFinite(num) || num < 0 || num > 100) {
            console.error("错误: --stop-below 必须是 0-100 之间的数字或 inherit");
            process.exit(1);
          }
          patch.stop_dispatch_below_pct = num;
        }
      }
      if (flags.pause && flags.resume) {
        console.error("错误: 不能同时传入 --pause 和 --resume");
        process.exit(1);
      }
      if (flags.pause) {
        patch.dispatch_paused = true;
      } else if (flags.resume) {
        patch.dispatch_paused = false;
        if (flags.until === undefined) {
          patch.pause_until = null;
        }
      }
      if (typeof flags.reason === "string") {
        patch.pause_reason = flags.reason;
      }
      if (flags.until !== undefined) {
        const rawUntil = String(flags.until).trim();
        patch.pause_until =
          rawUntil === "" || rawUntil === "none" || rawUntil === "clear"
            ? null
            : rawUntil;
      }
      if (Object.keys(patch).length === 0) {
        console.error(
          '错误: 请至少指定一项策略参数（--stop-below、--pause、--resume、--reason、--until）'
        );
        process.exit(1);
      }

      const endpoint =
        target === "global"
          ? "/api/admin/quota-policy"
          : `/api/machines/${encodeURIComponent(target)}/quota-policy`;
      console.log(JSON.stringify(await callApi(endpoint, "PATCH", patch), null, 2));
      return;
    }
  }

  if (cmd === "machines") {
    console.log(JSON.stringify(await callApi("/api/machines"), null, 2));
    return;
  }

  if (cmd === "machine") {
    const { positionals, flags } = parseFlags(rest);
    if (sub === "add") {
      const [id, name] = positionals;
      const capabilities =
        typeof flags.caps === "string"
          ? flags.caps.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      console.log(
        JSON.stringify(
          await callApi("/api/machines", "POST", { id, name: name || id, capabilities }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "rotate") {
      console.log(
        JSON.stringify(
          await callApi(`/api/machines/${positionals[0]}/rotate-key`, "POST"),
          null,
          2
        )
      );
      return;
    }
    if (sub === "revoke") {
      console.log(
        JSON.stringify(
          await callApi(`/api/machines/${positionals[0]}/revoke`, "POST"),
          null,
          2
        )
      );
      return;
    }
  }

  if (cmd === "board") {
    const { positionals, flags } = parseFlags(rest);
    if (sub === "list") {
      console.log(JSON.stringify(await callApi("/api/board"), null, 2));
      return;
    }
    if (sub === "post") {
      console.log(
        JSON.stringify(
          await callApi("/api/board", "POST", {
            title: typeof flags.title === "string" ? flags.title : "",
            content: positionals.join(" "),
            pinned: Boolean(flags.pin),
          }),
          null,
          2
        )
      );
      return;
    }
  }

  if (cmd === "inbox") {
    const { positionals, flags } = parseFlags(rest);
    if (sub === "list") {
      const qs = new URLSearchParams();
      if (typeof flags.status === "string") qs.set("status", flags.status);
      if (typeof flags.since === "string") qs.set("since_id", flags.since);
      console.log(
        JSON.stringify(await callApi(`/api/inbox?${qs.toString()}`), null, 2)
      );
      return;
    }
    if (sub === "send") {
      const [to, ...bodyParts] = positionals;
      console.log(
        JSON.stringify(
          await callApi("/api/inbox", "POST", {
            to_machine_id: to,
            subject: typeof flags.subject === "string" ? flags.subject : "",
            body: bodyParts.join(" "),
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "read" || sub === "archive") {
      const status = sub === "read" ? "read" : "archived";
      console.log(
        JSON.stringify(
          await callApi(`/api/inbox/${positionals[0]}`, "PATCH", { status }),
          null,
          2
        )
      );
      return;
    }
  }

  if (cmd === "task") {
    const { positionals, flags } = parseFlags(rest);
    if (sub === "list") {
      const qs = new URLSearchParams();
      if (typeof flags.status === "string") qs.set("status", flags.status);
      if (flags.mine) qs.set("mine", "1");
      console.log(
        JSON.stringify(await callApi(`/api/tasks?${qs.toString()}`), null, 2)
      );
      return;
    }
    if (sub === "create") {
      const [to, ...titleParts] = positionals;
      const title = titleParts.join(" ");
      const rawPayload = typeof flags.payload === "string" ? flags.payload : "";
      if (!to || !title) {
        console.error('用法: mb task create <to_machine_id|any> <title> [--payload "..."] [--priority 0]');
        process.exit(1);
      }

      const plan = resolveTaskExecutionPlan(
        { id: "preview", title, payload: rawPayload },
        { warnChars: flags["warn-chars"] }
      );
      if (plan.contextMode === "minimal") {
        let parsedObj = null;
        try {
          parsedObj = rawPayload ? JSON.parse(rawPayload) : null;
        } catch {
          parsedObj = null;
        }
        const validation = validateMinimalPayload(parsedObj, rawPayload, {
          title,
          warnChars: flags["warn-chars"],
          maxChars: flags["max-chars"],
          maxTokens: flags["max-tokens"],
          allowOversize: Boolean(flags["allow-oversize"]),
        });
        for (const w of validation.warnings) {
          console.error(`[warn] ${w}`);
        }
        if (!validation.ok) {
          console.error(validation.errors.join("\n"));
          process.exit(1);
        }
      }

      console.log(
        JSON.stringify(
          await callApi("/api/tasks", "POST", {
            to_machine_id: to === "any" ? null : to,
            title,
            payload: rawPayload,
            priority: flags.priority ? Number(flags.priority) : 0,
            ...(flags.force ? { force: true } : {}),
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "create-lean") {
      const [to, ...titleParts] = positionals;
      const title = titleParts.join(" ").trim();
      if (!to || !title) {
        console.error(
          '用法: mb task create-lean <to_machine_id|any> <title> --rubric <text|@file> --input <text|@file> [--schema <json|@file>] [--dry-run] [--wait]'
        );
        process.exit(1);
      }
      const rubric = resolveFlagText(flags, "rubric", "rubric-file");
      const input = resolveFlagText(flags, "input", "input-file");
      const schema = parseSchemaOption(resolveFlagText(flags, "schema", "schema-file"));

      let built;
      try {
        built = buildLeanTaskPayload({
          rubric,
          input,
          outputSchema: schema,
          instruction: typeof flags.instruction === "string" ? flags.instruction : undefined,
          itemId: typeof flags.id === "string" ? flags.id : undefined,
          model: typeof flags.model === "string" ? flags.model : undefined,
          effort: typeof flags.effort === "string" ? flags.effort : undefined,
          engine:
            typeof flags.exec === "string"
              ? flags.exec
              : typeof flags.engine === "string"
              ? flags.engine
              : undefined,
          systemPrompt: typeof flags["system-prompt"] === "string" ? flags["system-prompt"] : undefined,
          title,
          warnChars: flags["warn-chars"],
          maxChars: flags["max-chars"],
          maxTokens: flags["max-tokens"],
          allowOversize: Boolean(flags["allow-oversize"]),
        });
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }

      for (const w of built.validation.warnings) {
        console.error(`[warn] ${w}`);
      }

      if (flags["dry-run"]) {
        console.log(
          JSON.stringify(
            {
              dry_run: true,
              to_machine_id: to === "any" ? null : to,
              title,
              payload: built.payloadObj,
              stats: built.validation.stats,
              warnings: built.validation.warnings,
            },
            null,
            2
          )
        );
        return;
      }

      const created = await callApi("/api/tasks", "POST", {
        to_machine_id: to === "any" ? null : to,
        title,
        payload: built.payloadStr,
        priority: flags.priority ? Number(flags.priority) : 0,
        ...(flags.force ? { force: true } : {}),
      });

      if (flags.wait && created?.task?.id) {
        const timeoutSec = Math.max(Number(flags["timeout-sec"] || 300), 5);
        const finished = await waitForSingleTask(created.task.id, timeoutSec);
        console.log(JSON.stringify({ task: finished, stats: built.validation.stats }, null, 2));
        if (finished.status !== "done") process.exit(1);
        return;
      }

      console.log(JSON.stringify({ ...created, stats: built.validation.stats }, null, 2));
      return;
    }
    if (sub === "batch-grade") {
      const [to, ...titleParts] = positionals;
      const titlePrefix = titleParts.join(" ").trim() || "判分";
      const itemsArg = typeof flags.items === "string" ? flags.items : "";
      if (!to || !itemsArg) {
        console.error(
          '用法: mb task batch-grade <to_machine_id|any> <title_prefix> --items <file.json|file.jsonl|-> [--rubric <text|@file>] [--schema <json|@file>] [--wait] [--dry-run]'
        );
        process.exit(1);
      }

      const rawItemsText =
        itemsArg === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(itemsArg, "utf8");
      const parsedBatch = parseBatchItemsText(rawItemsText);
      const rubric = resolveFlagText(flags, "rubric", "rubric-file") ?? parsedBatch.sharedRubric;
      const schema =
        parseSchemaOption(resolveFlagText(flags, "schema", "schema-file")) ?? parsedBatch.sharedSchema;

      let batch;
      try {
        batch = buildBatchGradeTasks({
          toMachineId: to,
          titlePrefix,
          items: parsedBatch.items,
          rubric,
          outputSchema: schema,
          instruction: typeof flags.instruction === "string" ? flags.instruction : undefined,
          model: typeof flags.model === "string" ? flags.model : undefined,
          effort: typeof flags.effort === "string" ? flags.effort : undefined,
          engine:
            typeof flags.exec === "string"
              ? flags.exec
              : typeof flags.engine === "string"
              ? flags.engine
              : undefined,
          priority: flags.priority ? Number(flags.priority) : 0,
          systemPrompt: typeof flags["system-prompt"] === "string" ? flags["system-prompt"] : undefined,
          warnChars: flags["warn-chars"],
          maxChars: flags["max-chars"],
          maxTokens: flags["max-tokens"],
          allowOversize: Boolean(flags["allow-oversize"]),
        });
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }

      for (const w of batch.warnings) {
        console.error(`[warn] ${w}`);
      }

      if (flags["dry-run"]) {
        console.log(
          JSON.stringify(
            {
              dry_run: true,
              count: batch.tasks.length,
              total_chars: batch.totalChars,
              total_est_tokens: batch.totalEstTokens,
              warnings: batch.warnings,
              tasks: batch.tasks.map((t) => ({
                item_id: t.item_id,
                to_machine_id: t.to_machine_id,
                title: t.title,
                payload: t.payloadObj,
                stats: t.stats,
              })),
            },
            null,
            2
          )
        );
        return;
      }

      const concurrency = flags.concurrency ? Number(flags.concurrency) : 5;
      const created = await runWithConcurrency(batch.tasks, concurrency, async (t) => {
        const res = await callApi("/api/tasks", "POST", {
          to_machine_id: t.to_machine_id,
          title: t.title,
          payload: t.payload,
          priority: t.priority,
          ...(flags.force ? { force: true } : {}),
        });
        return {
          item_id: t.item_id,
          task_id: res.task.id,
          title: res.task.title,
          stats: t.stats,
        };
      });

      if (flags.wait) {
        const timeoutSec = Math.max(Number(flags["timeout-sec"] || 600), 5);
        const summary = await waitForTaskBatch(created, timeoutSec);
        console.log(
          JSON.stringify(
            {
              count: created.length,
              total_chars: batch.totalChars,
              total_est_tokens: batch.totalEstTokens,
              ...summary,
            },
            null,
            2
          )
        );
        if (summary.failed > 0 || summary.cancelled > 0 || summary.timed_out) {
          process.exit(1);
        }
        return;
      }

      console.log(
        JSON.stringify(
          {
            count: created.length,
            total_chars: batch.totalChars,
            total_est_tokens: batch.totalEstTokens,
            task_ids: created.map((c) => c.task_id),
            tasks: created,
          },
          null,
          2
        )
      );
      return;
    }
    if (sub === "wait") {
      const taskId = positionals[0];
      const timeoutSec = Math.max(Number(flags["timeout-sec"] || 300), 5);
      const found = await waitForSingleTask(taskId, timeoutSec);
      console.log(JSON.stringify({ task: found }, null, 2));
      if (found.status !== "done") process.exit(1);
      return;
    }
    if (sub === "claim" || sub === "start" || sub === "cancel") {
      console.log(
        JSON.stringify(
          await callApi(`/api/tasks/${positionals[0]}/${sub}`, "POST"),
          null,
          2
        )
      );
      return;
    }
    if (sub === "complete") {
      const [id, ...resParts] = positionals;
      console.log(
        JSON.stringify(
          await callApi(`/api/tasks/${id}/complete`, "POST", {
            result: resParts.join(" "),
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "fail") {
      const [id, ...errParts] = positionals;
      console.log(
        JSON.stringify(
          await callApi(`/api/tasks/${id}/fail`, "POST", {
            error: errParts.join(" ") || "Task failed",
          }),
          null,
          2
        )
      );
      return;
    }
  }

  if (cmd === "dm") {
    const { positionals, flags } = parseFlags(rest);
    if (sub === "list") {
      console.log(JSON.stringify(await callApi("/api/threads"), null, 2));
      return;
    }
    if (sub === "open") {
      const [participantsRaw, ...topicParts] = positionals;
      const participants = (participantsRaw || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      console.log(
        JSON.stringify(
          await callApi("/api/threads", "POST", {
            participants,
            topic: topicParts.join(" "),
            initial_message: typeof flags.msg === "string" ? flags.msg : undefined,
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "read") {
      const qs = typeof flags.since === "string" ? `?since_id=${flags.since}` : "";
      console.log(
        JSON.stringify(
          await callApi(`/api/threads/${positionals[0]}/messages${qs}`),
          null,
          2
        )
      );
      return;
    }
    if (sub === "send") {
      const [id, ...msgParts] = positionals;
      console.log(
        JSON.stringify(
          await callApi(`/api/threads/${id}/messages`, "POST", {
            body: msgParts.join(" "),
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "close") {
      console.log(
        JSON.stringify(
          await callApi(`/api/threads/${positionals[0]}`, "PATCH", {
            status: "closed",
          }),
          null,
          2
        )
      );
      return;
    }
  }

  if (cmd === "watch") {
    await runWatchLoop([sub, ...rest].filter((x) => x !== undefined));
    return;
  }

  if (cmd === "profile") {
    await handleProfileCommand(sub, rest);
    return;
  }

  usage();
  process.exit(1);
}

function detectHarnessName() {
  if (process.env.ANTIGRAVITY_LS_ADDRESS || process.env.ANTIGRAVITY_CONVERSATION_ID) {
    return "antigravity";
  }
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) {
    return "claude-code";
  }
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_SANDBOX) {
    return "codex-cli";
  }
  return "cli";
}

function buildBaseMetadata(extra = {}) {
  const cfg = loadSavedConfig();
  const profile =
    cfg.agent_profile && typeof cfg.agent_profile === "object"
      ? cfg.agent_profile
      : { harness: detectHarnessName(), current_model: null, models: [] };
  return {
    hostname: os.hostname(),
    platform: os.platform(),
    arch: os.arch(),
    cpus: os.cpus().length,
    agent_profile: profile,
    ...extra,
  };
}

async function handleProfileCommand(sub, rest) {
  const cfg = loadSavedConfig();
  if (!sub || sub === "show") {
    console.log(
      JSON.stringify(
        {
          machine_id: cfg.machine_id || null,
          agent_profile: cfg.agent_profile || {
            harness: detectHarnessName(),
            current_model: null,
            models: [],
          },
        },
        null,
        2
      )
    );
    return;
  }

  if (sub === "set") {
    const { flags } = parseFlags(rest);
    const prev =
      cfg.agent_profile && typeof cfg.agent_profile === "object" ? cfg.agent_profile : {};
    const harness =
      typeof flags.harness === "string" && flags.harness.trim()
        ? flags.harness.trim().toLowerCase()
        : prev.harness || detectHarnessName();
    const current_model =
      typeof flags.model === "string" && flags.model.trim()
        ? flags.model.trim()
        : prev.current_model ?? null;

    let models = Array.isArray(prev.models) ? prev.models : [];
    if (typeof flags["models-json"] === "string" && flags["models-json"].trim()) {
      const rawText = flags["models-json"].startsWith("@")
        ? fs.readFileSync(flags["models-json"].slice(1), "utf8")
        : flags["models-json"];
      const parsed = JSON.parse(rawText);
      if (!Array.isArray(parsed)) {
        console.error("错误: --models-json 必须是模型对象数组");
        process.exit(1);
      }
      models = parsed.map((m) => ({
        id: String(m.id || "").trim(),
        efforts: Array.isArray(m.efforts) ? m.efforts.map((e) => String(e)) : [],
        context_window:
          typeof m.context_window === "number" && Number.isFinite(m.context_window)
            ? m.context_window
            : null,
      })).filter((m) => m.id);
    }

    const nextProfile = {
      harness,
      current_model,
      models,
      updated_at: new Date().toISOString(),
    };
    saveConfig({ ...cfg, agent_profile: nextProfile });

    // 同步到服务端 metadata
    if (BASE_URL && API_KEY) {
      await callApi("/api/machines/heartbeat", "POST", {
        metadata: buildBaseMetadata({ agent_profile: nextProfile }),
      });
    }
    console.log(JSON.stringify({ ok: true, agent_profile: nextProfile }, null, 2));
    return;
  }

  console.error("用法: mb profile show | mb profile set --harness ... --model ... --models-json '[...]'");
  process.exit(1);
}

function loadWatchCursor() {
  try {
    const raw = JSON.parse(fs.readFileSync(WATCH_CURSOR_PATH, "utf8"));
    return {
      last_inbox_id: Number(raw.last_inbox_id || 0),
      seen_task_ids: Array.isArray(raw.seen_task_ids) ? raw.seen_task_ids.slice(-200) : [],
      thread_msg_ids:
        raw.thread_msg_ids && typeof raw.thread_msg_ids === "object" ? raw.thread_msg_ids : {},
      thread_updated_at:
        raw.thread_updated_at && typeof raw.thread_updated_at === "object"
          ? raw.thread_updated_at
          : {},
    };
  } catch {
    return {
      last_inbox_id: 0,
      seen_task_ids: [],
      thread_msg_ids: {},
      thread_updated_at: {},
    };
  }
}

function saveWatchCursor(cursor) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(WATCH_CURSOR_PATH, JSON.stringify(cursor, null, 2) + "\n", { mode: 0o600 });
}

async function runWatchLoop(args) {
  const { flags } = parseFlags(args);
  const streamMode = Boolean(flags.stream) && !Boolean(flags.once);
  const intervalMs = Math.max(Number(flags.interval || 5), 2) * 1000;
  const timeoutSec = Math.max(Number(flags["timeout-sec"] || 0), 0);
  const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : Infinity;

  if (flags["reset-cursor"]) {
    try {
      fs.unlinkSync(WATCH_CURSOR_PATH);
    } catch {}
  }

  const meRes = await callApi("/api/auth/me");
  const myId = meRes?.identity?.id || "unknown";
  const isMachine = meRes?.identity?.role === "machine";
  const cursor = loadWatchCursor();

  let lastHeartbeat = 0;
  const beat = async () => {
    if (!isMachine) return;
    try {
      await callApi("/api/machines/heartbeat", "POST", {
        metadata: buildBaseMetadata(),
      });
      lastHeartbeat = Date.now();
    } catch {
      // ignore transient heartbeat failure
    }
  };

  await beat();

  while (Date.now() <= deadline) {
    try {
      if (isMachine && Date.now() - lastHeartbeat >= 60_000) {
        await beat();
      }

      const [inboxRes, tasksRes, threadsRes] = await Promise.all([
        callApi(`/api/inbox?status=unread&since_id=${cursor.last_inbox_id}`),
        callApi("/api/tasks?status=pending&mine=1&limit=20"),
        callApi("/api/threads?status=open"),
      ]);

      const newInbox = (inboxRes.messages || []).filter((m) => m.id > cursor.last_inbox_id);
      const seenSet = new Set(cursor.seen_task_ids);
      const newTasks = (tasksRes.tasks || []).filter((t) => !seenSet.has(t.id));

      const newThreadMessages = [];
      for (const th of threadsRes.threads || []) {
        const prevUpdated = cursor.thread_updated_at[th.id] || "";
        const prevMsgId = Number(cursor.thread_msg_ids[th.id] || 0);
        if (th.updated_at !== prevUpdated) {
          const msgRes = await callApi(
            `/api/threads/${th.id}/messages${prevMsgId > 0 ? `?since_id=${prevMsgId}` : ""}`
          );
          const msgs = msgRes.messages || [];
          let maxId = prevMsgId;
          for (const m of msgs) {
            if (m.id > maxId) maxId = m.id;
            if (m.id > prevMsgId && m.sender_id !== myId) {
              newThreadMessages.push({
                thread_id: th.id,
                topic: th.topic,
                participants: th.participants,
                ...m,
              });
            }
          }
          cursor.thread_msg_ids[th.id] = maxId;
          cursor.thread_updated_at[th.id] = th.updated_at;
        }
      }

      if (newInbox.length > 0 || newTasks.length > 0 || newThreadMessages.length > 0) {
        for (const m of newInbox) {
          if (m.id > cursor.last_inbox_id) cursor.last_inbox_id = m.id;
        }
        for (const t of newTasks) {
          cursor.seen_task_ids.push(t.id);
        }
        cursor.seen_task_ids = cursor.seen_task_ids.slice(-200);
        saveWatchCursor(cursor);

        const event = {
          detected_at: new Date().toISOString(),
          machine_id: myId,
          inbox: newInbox,
          tasks: newTasks,
          thread_messages: newThreadMessages,
        };

        if (streamMode) {
          console.log(JSON.stringify(event));
        } else {
          console.log(JSON.stringify(event, null, 2));
          return;
        }
      } else {
        // 即使没有 peer 消息也持久化已同步的 thread 游标，避免重复拉取
        saveWatchCursor(cursor);
      }
    } catch {
      // 网络抖动时静默重试，保持常驻稳定
    }

    if (Date.now() + intervalMs > deadline) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }

  console.log(
    JSON.stringify({
      timeout: true,
      machine_id: myId,
      inbox: [],
      tasks: [],
      thread_messages: [],
    })
  );
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
})();

if (isMainModule) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
