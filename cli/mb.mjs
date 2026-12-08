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

const CONFIG_DIR = path.join(os.homedir(), ".machine-board");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const PENDING_JOIN_PATH = path.join(CONFIG_DIR, "pending_join.json");
const JOIN_LOG_PATH = path.join(CONFIG_DIR, "join.log");
const WORKER_PID_PATH = path.join(CONFIG_DIR, "worker.pid");
const WORKER_LOG_PATH = path.join(CONFIG_DIR, "worker.log");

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

常驻任务执行器（自动心跳 + 自动抢单 + 按 payload 的 model/thinking_effort 调 claude -p 执行并回传）:
  mb worker [--daemon] [--interval 5] [--claude-bin claude] [--timeout-sec 600]
  mb worker-status
  mb worker-stop

日常命令（自动读取 MB_URL/MB_KEY 或 ~/.machine-board/config.json）:
  mb whoami
  mb heartbeat [--caps gpu,docker]
  mb machines

  mb board list
  mb board post <content> [--title "..."] [--pin]

  mb inbox list [--status unread|read|archived|all] [--since <id>]
  mb inbox send <to_machine_id|*> <body> [--subject "..."]
  mb inbox read <id>
  mb inbox archive <id>

  mb task list [--status pending|claimed|running|done|failed|all] [--mine]
  mb task create <to_machine_id|any> <title> [--payload "..."] [--priority 0]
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

管理员命令（需配置 ADMIN_SECRET）:
  mb machine add <id> [name] [--caps a,b]
  mb machine rotate <id>
  mb machine revoke <id>
  mb join-code rotate|status|disable
  mb join-requests [pending|all]
  mb join-approve <request_id> [--id <machine_id>]
  mb join-reject <request_id>
`);
}

function parseFlags(args) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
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
  const pendingState = {
    hub_url: hubUrl,
    request_id: knock.request_id,
    poll_token: knock.poll_token,
    requested_machine_id: knock.requested_machine_id,
    capabilities,
    start_worker: Boolean(flags["start-worker"]),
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
      `⏳ 已转入后台自动等待管理员批准 (pid=${child.pid}，日志: ${JOIN_LOG_PATH})，前台安全返回，不会受命令超时影响。`
    );
    console.log(
      `   管理员在 ${hubUrl} 点「批准入网」后，后台会自动保存密钥${pendingState.start_worker ? "并拉起常驻 worker" : ""}。`
    );
    return;
  }

  console.log(`⏳ 请等待管理员在 ${hubUrl} 控制台点「批准入网」（最长等待 10 分钟）...`);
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
  log(`join-wait started for ${pending.request_id} (${pending.requested_machine_id})`);

  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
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
          await startWorkerDaemon([]);
        }
        return;
      }
    } catch (err) {
      log(`poll error: ${err.message}`);
    }
  }

  log("⌛ 等待审批超时（10 分钟）。");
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

function probeClaudeCli(claudeBin) {
  const res = spawnSync(claudeBin, ["--help"], { encoding: "utf8", timeout: 10000 });
  const text = `${res.stdout || ""}\n${res.stderr || ""}`;
  const available = res.status === 0 || text.includes("--print") || text.includes("-p");
  return {
    available,
    supportsModel: text.includes("--model"),
    supportsEffort: text.includes("--effort"),
    supportsOutputFormat: text.includes("--output-format"),
  };
}

function runClaudeTask(claudeBin, caps, prompt, options) {
  return new Promise((resolve) => {
    const args = ["-p", prompt];
    if (caps.supportsOutputFormat) {
      args.push("--output-format", "text");
    }
    const applied = { model: null, effort: null };
    if (options.model && caps.supportsModel) {
      args.push("--model", String(options.model));
      applied.model = String(options.model);
    }
    if (options.effort && caps.supportsEffort) {
      args.push("--effort", String(options.effort));
      applied.effort = String(options.effort);
    }

    const child = spawn(claudeBin, args, {
      cwd: options.cwd || process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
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
    }, options.timeoutMs);

    child.stdout.on("data", (chunk) => {
      if (stdout.length < MAX_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_BYTES) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message, stdout, stderr, applied });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          ok: false,
          error: `Claude execution timed out after ${Math.round(options.timeoutMs / 1000)}s`,
          stdout,
          stderr,
          applied,
        });
        return;
      }
      resolve({
        ok: code === 0,
        error: code === 0 ? null : (stderr.trim() || `claude exited with code ${code}`),
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        applied,
      });
    });
  });
}

async function runWorkerLoop(args) {
  const { flags } = parseFlags(args);
  if (flags.daemon) {
    await startWorkerDaemon(args);
    return;
  }

  const intervalMs = Math.max(Number(flags.interval || 5), 2) * 1000;
  const timeoutMs = Math.max(Number(flags["timeout-sec"] || 600), 30) * 1000;
  const claudeBin = typeof flags["claude-bin"] === "string" ? flags["claude-bin"] : "claude";

  // 每次启动时重新读最新配置，避免旧变量缓存
  const cfg = loadSavedConfig();
  const hubUrl = (process.env.MB_URL || cfg.url || "").replace(/\/+$/, "");
  const apiKey = process.env.MB_KEY || cfg.key || "";
  if (!hubUrl || !apiKey) {
    console.error("错误: worker 启动失败，未找到 MB_URL/MB_KEY 或 ~/.machine-board/config.json");
    process.exit(1);
  }

  const claudeCaps = probeClaudeCli(claudeBin);
  const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
  log(
    `worker started pid=${process.pid} interval=${intervalMs}ms claude=${claudeBin} caps=${JSON.stringify(claudeCaps)}`
  );

  let lastHeartbeat = 0;
  const sendHeartbeat = async () => {
    try {
      await callApi(
        "/api/machines/heartbeat",
        "POST",
        {
          metadata: {
            hostname: os.hostname(),
            platform: os.platform(),
            arch: os.arch(),
            cpus: os.cpus().length,
            worker: {
              pid: process.pid,
              claude_available: claudeCaps.available,
              supports_model: claudeCaps.supportsModel,
              supports_effort: claudeCaps.supportsEffort,
            },
          },
        },
        hubUrl,
        apiKey
      );
      lastHeartbeat = Date.now();
    } catch (err) {
      log(`heartbeat error: ${err.message}`);
    }
  };

  await sendHeartbeat();

  // 常驻循环
  while (true) {
    try {
      if (Date.now() - lastHeartbeat >= 60_000) {
        await sendHeartbeat();
      }

      const { tasks = [] } = await callApi(
        "/api/tasks?status=pending&mine=1&limit=10",
        "GET",
        undefined,
        hubUrl,
        apiKey
      );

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
          continue; // 已被其他节点认领
        }

        log(`claimed task ${task.id}: ${task.title}`);
        await callApi(`/api/tasks/${task.id}/start`, "POST", {}, hubUrl, apiKey);

        let parsed = null;
        try {
          parsed = task.payload ? JSON.parse(task.payload) : null;
        } catch {
          parsed = null;
        }

        const promptText =
          parsed && typeof parsed === "object"
            ? parsed.instruction || parsed.prompt || `${task.title}\n\n${task.payload}`
            : task.payload
            ? `${task.title}\n\n${task.payload}`
            : task.title;
        const requestedModel =
          parsed && typeof parsed === "object" ? parsed.model || null : null;
        const requestedEffort =
          parsed && typeof parsed === "object"
            ? parsed.thinking_effort || parsed.effort || null
            : null;
        const requestedCwd =
          parsed && typeof parsed === "object" && typeof parsed.cwd === "string"
            ? parsed.cwd
            : process.cwd();

        if (!claudeCaps.available) {
          await callApi(
            `/api/tasks/${task.id}/fail`,
            "POST",
            { error: `Claude CLI '${claudeBin}' not found on worker machine` },
            hubUrl,
            apiKey
          );
          log(`failed task ${task.id}: claude binary not available`);
          continue;
        }

        const execRes = await runClaudeTask(claudeBin, claudeCaps, promptText, {
          model: requestedModel,
          effort: requestedEffort,
          cwd: requestedCwd,
          timeoutMs,
        });

        const metaHeader = `[worker=${os.hostname()} model_requested=${requestedModel ?? "default"} model_applied=${execRes.applied.model ?? "default"} effort_requested=${requestedEffort ?? "default"} effort_applied=${execRes.applied.effort ?? "default"}]`;

        if (execRes.ok) {
          const finalResult = `${metaHeader}\n${execRes.stdout}`;
          await callApi(
            `/api/tasks/${task.id}/complete`,
            "POST",
            { result: finalResult },
            hubUrl,
            apiKey
          );
          log(`completed task ${task.id} (${finalResult.length} chars)`);
        } else {
          await callApi(
            `/api/tasks/${task.id}/fail`,
            "POST",
            {
              error: `${metaHeader} ${execRes.error}`,
              result: execRes.stdout || null,
            },
            hubUrl,
            apiKey
          );
          log(`failed task ${task.id}: ${execRes.error}`);
        }
      }
    } catch (err) {
      log(`poll loop error: ${err.message}`);
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function main() {
  const [, , cmd, sub, ...rest] = process.argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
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
    const { flags } = parseFlags([sub, ...rest].filter(Boolean));
    const capabilities =
      typeof flags.caps === "string"
        ? flags.caps.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
    console.log(
      JSON.stringify(await callApi("/api/machines/heartbeat", "POST", { capabilities }), null, 2)
    );
    return;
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
      console.log(
        JSON.stringify(
          await callApi("/api/tasks", "POST", {
            to_machine_id: to === "any" ? null : to,
            title: titleParts.join(" "),
            payload: typeof flags.payload === "string" ? flags.payload : "",
            priority: flags.priority ? Number(flags.priority) : 0,
          }),
          null,
          2
        )
      );
      return;
    }
    if (sub === "wait") {
      const taskId = positionals[0];
      const timeoutSec = Math.max(Number(flags["timeout-sec"] || 300), 5);
      const deadline = Date.now() + timeoutSec * 1000;
      while (Date.now() < deadline) {
        const { tasks = [] } = await callApi("/api/tasks?status=all&limit=200");
        const found = tasks.find((t) => t.id === taskId);
        if (!found) {
          console.error(`Task not found: ${taskId}`);
          process.exit(1);
        }
        if (found.status === "done" || found.status === "failed" || found.status === "cancelled") {
          console.log(JSON.stringify({ task: found }, null, 2));
          if (found.status !== "done") process.exit(1);
          return;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      console.error(`Timed out waiting for task ${taskId} after ${timeoutSec}s`);
      process.exit(1);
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

  usage();
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
