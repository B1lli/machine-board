#!/usr/bin/env node
/**
 * Machine Board 零依赖多机 CLI（兼容 Node 18+ 与 Bun）
 * 环境变量：
 *   MB_URL  - 例如 https://hub-xxxxx.pages.dev 或 http://127.0.0.1:8788
 *   MB_KEY  - 本机独立密钥（mb_<id>_...）或管理员密钥
 */

const BASE_URL = (process.env.MB_URL || "").replace(/\/+$/, "");
const API_KEY = process.env.MB_KEY || "";

function usage() {
  console.log(`Machine Board CLI (需配置 MB_URL 与 MB_KEY)

用法:
  mb whoami
  mb heartbeat [--caps gpu,docker]
  mb machines
  mb machine add <id> [name] [--caps a,b]          (管理员)
  mb machine rotate <id>                           (管理员)
  mb machine revoke <id>                           (管理员)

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

async function callApi(path, method = "GET", body) {
  if (!BASE_URL || !API_KEY) {
    console.error("错误: 请先设置环境变量 MB_URL 和 MB_KEY");
    process.exit(1);
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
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

async function main() {
  const [, , cmd, sub, ...rest] = process.argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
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
