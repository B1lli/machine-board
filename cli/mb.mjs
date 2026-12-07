#!/usr/bin/env node
/**
 * Machine Board 零依赖多机 CLI（兼容 Node 18+ 与 Bun）
 * 凭证加载优先级：
 *   1. 环境变量 MB_URL 与 MB_KEY
 *   2. 本机配置文件 ~/.machine-board/config.json（由 `mb join` 自动生成，权限 600）
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_DIR = path.join(os.homedir(), ".machine-board");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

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
  mb join <hub_url> <join_code> [--id <machine_id>] [--name "<显示名>"] [--caps gpu,docker]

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
  console.log(
    `🔔 已提交入网申请 (request_id=${knock.request_id}, 申请ID=${knock.requested_machine_id})`
  );
  console.log(`⏳ 请等待管理员在 ${hubUrl} 控制台点「批准入网」（最长等待 10 分钟）...`);

  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const pollRes = await fetch(`${hubUrl}/api/join/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        request_id: knock.request_id,
        poll_token: knock.poll_token,
      }),
    });
    if (!pollRes.ok) {
      console.error(`轮询状态失败 (HTTP ${pollRes.status})`);
      process.exit(1);
    }
    const poll = await pollRes.json();
    if (poll.status === "pending") continue;
    if (poll.status === "rejected") {
      console.error("❌ 管理员已拒绝本次入网申请。");
      process.exit(1);
    }
    if (poll.status === "expired" || poll.status === "claimed") {
      console.error(`❌ 申请已失效 (${poll.status})，请重新执行 mb join。`);
      process.exit(1);
    }
    if (poll.status === "approved" && poll.key) {
      saveConfig({
        url: hubUrl,
        key: poll.key,
        machine_id: poll.machine_id,
        joined_at: new Date().toISOString(),
      });
      // 立即发一次心跳点亮在线状态
      await callApi("/api/machines/heartbeat", "POST", { capabilities }, hubUrl, poll.key);
      console.log(`✅ 审批通过！已作为 '${poll.machine_id}' 正式入网。`);
      console.log(`🔐 专属密钥已自动保存至 ${CONFIG_PATH}（权限 600），后续命令无需再配环境变量。`);
      return;
    }
  }

  console.error("⌛ 等待审批超时（10 分钟），请重新执行 mb join。");
  process.exit(1);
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
