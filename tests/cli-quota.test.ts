import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCodexArgs,
  collectQuotaTelemetry,
  normalizeCliQuotaPayload,
  parseCodexRolloutContent,
  parseFlags,
  readBuiltinCodexQuota,
} from "../cli/mb.mjs";
import { createApp } from "../server/app";
import { createTestD1 } from "./d1-shim";

describe("CLI Quota Probe & Codex Worker Helpers", () => {
  it("parses Codex rollout rate_limits and picks the most constrained active window", () => {
    const nowMs = Date.parse("2026-12-09T06:00:00.000Z");
    const futurePrimary = Math.floor((nowMs + 2 * 3600_000) / 1000);
    const futureWeekly = Math.floor((nowMs + 48 * 3600_000) / 1000);

    const rollout = [
      JSON.stringify({ type: "session_meta", payload: { id: "s1" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-09T05:59:00.000Z",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 40, window_minutes: 300, resets_at: futurePrimary },
            secondary: { used_percent: 93, window_minutes: 10080, resets_at: futureWeekly },
          },
        },
      }),
    ].join("\n");

    const parsed = parseCodexRolloutContent(rollout, nowMs);
    expect(parsed).not.toBeNull();
    expect(parsed!.provider).toBe("codex");
    expect(parsed!.window_label).toBe("weekly");
    expect(parsed!.remaining_pct).toBe(7);
    expect(parsed!.used_pct).toBe(93);
    expect(parsed!.status).toBe("low");
    expect(parsed!.reset_at).toBe(new Date(futureWeekly * 1000).toISOString());
  });

  it("auto-resets expired Codex rollout rate_limits windows to 100% remaining", () => {
    const nowMs = Date.parse("2026-12-09T10:00:00.000Z");
    const expiredReset = Math.floor(Date.parse("2026-12-09T09:30:00.000Z") / 1000);

    const rollout = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 100, window_minutes: 300, resets_at: expiredReset },
          rate_limit_reached_type: "primary",
        },
      },
    });

    const parsed = parseCodexRolloutContent(rollout, nowMs);
    expect(parsed).not.toBeNull();
    expect(parsed!.remaining_pct).toBe(100);
    expect(parsed!.used_pct).toBe(0);
    expect(parsed!.status).toBe("ok");
  });

  it("reads the newest rollout file under CODEX_HOME/sessions", () => {
    const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), "mb-codex-home-"));
    try {
      const dayDir = path.join(tmpCodexHome, "sessions", "2026", "12", "09");
      fs.mkdirSync(dayDir, { recursive: true });
      const nowMs = Date.parse("2026-12-09T08:00:00.000Z");
      const futureReset = Math.floor((nowMs + 3600_000) / 1000);

      fs.writeFileSync(
        path.join(dayDir, "rollout-2026-12-09T07-00-00-older.jsonl"),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: { primary: { used_percent: 20, window_minutes: 300, resets_at: futureReset } },
          },
        }) + "\n"
      );

      fs.writeFileSync(
        path.join(dayDir, "rollout-2026-12-09T07-55-00-newer.jsonl"),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: { primary: { used_percent: 96, window_minutes: 300, resets_at: futureReset } },
          },
        }) + "\n"
      );

      const quota = readBuiltinCodexQuota(tmpCodexHome, nowMs);
      expect(quota).not.toBeNull();
      expect(quota!.remaining_pct).toBe(4);
      expect(quota!.window_label).toBe("5h");
      expect(quota!.status).toBe("low");
    } finally {
      fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    }
  });

  it("normalizes --quota-cmd JSON contract payloads and executes custom quota-cmd", () => {
    const normalized = normalizeCliQuotaPayload(
      { quotas: [{ provider: "codex", used_percent: 105, window_minutes: 1440 }] },
      "codex"
    );
    expect(normalized.length).toBe(1);
    expect(normalized[0].remaining_pct).toBe(0);
    expect(normalized[0].used_pct).toBe(100);
    expect(normalized[0].window_label).toBe("daily");
    expect(normalized[0].status).toBe("exhausted");

    const fromCmd = collectQuotaTelemetry({
      execEngine: "codex",
      quotaCmd: `node -e 'console.log(JSON.stringify({provider:"codex",remaining_pct:18,window_label:"5h"}))'`,
    });
    expect(fromCmd.length).toBe(1);
    expect(fromCmd[0].remaining_pct).toBe(18);
    expect(fromCmd[0].used_pct).toBe(82);
    expect(fromCmd[0].status).toBe("low");
  });

  it("parses boolean/value flags cleanly and builds codex exec args with effort and outputFile", () => {
    const { positionals, flags } = parseFlags([
      "--pause",
      "vm-codex",
      "--stop-below",
      "0",
      "--exec=codex",
    ]);
    expect(positionals).toEqual(["vm-codex"]);
    expect(flags.pause).toBe(true);
    expect(flags["stop-below"]).toBe("0");
    expect(flags.exec).toBe("codex");

    const built = buildCodexArgs(
      {
        available: true,
        supportsEphemeral: true,
        supportsSkipGitRepoCheck: true,
        supportsCd: true,
        supportsSandbox: true,
        supportsModel: true,
        supportsEffort: true,
        supportsOutputLastMessage: true,
      },
      "Fix bug",
      {
        cwd: "/tmp/repo",
        sandbox: "workspace-write",
        model: "gpt-5.6-sol",
        effort: "high",
        outputFile: "/tmp/out.txt",
      }
    );
    expect(built.args).toContain("exec");
    expect(built.args).toContain("--skip-git-repo-check");
    expect(built.args).toContain("-s");
    expect(built.args).toContain("workspace-write");
    expect(built.args).toContain("-m");
    expect(built.args).toContain("gpt-5.6-sol");
    expect(built.args).toContain("-c");
    expect(built.args).toContain('model_reasoning_effort="high"');
    expect(built.args).toContain("-o");
    expect(built.args).toContain("/tmp/out.txt");
    expect(built.applied.effort).toBe("high");
  });

  it("executes mb quota status, mb quota policy, and mb task create --force end-to-end against hub API", async () => {
    const ADMIN_SECRET = "cli-test-admin-secret-123456";
    const app = createApp();
    const env = { DB: createTestD1(), ADMIN_SECRET };
    const server = Bun.serve({
      port: 0,
      fetch: (request) => app.fetch(request, env),
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const mbPath = path.join(import.meta.dir, "..", "cli", "mb.mjs");

    const runMb = (args: string[], key = ADMIN_SECRET) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [mbPath, ...args], {
          env: { ...process.env, MB_URL: baseUrl, MB_KEY: key },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.on("close", (code) => resolve({ status: code, stdout, stderr }));
      });

    try {
      // 注册机器并上报 5% 额度
      const addRes = await runMb(["machine", "add", "vm-cli", "VM CLI"]);
      expect(addRes.status).toBe(0);
      const { key: machineKey } = JSON.parse(addRes.stdout) as { key: string };

      const hbRes = await runMb(
        [
          "heartbeat",
          "--quota-json",
          JSON.stringify({ provider: "codex", remaining_pct: 5, window_label: "5h" }),
        ],
        machineKey
      );
      expect(hbRes.status).toBe(0);

      // mb quota status
      const statusRes = await runMb(["quota", "status", "vm-cli"]);
      expect(statusRes.status).toBe(0);
      const statusJson = JSON.parse(statusRes.stdout) as {
        machine: { dispatch_gate: { blocked: boolean; remaining_pct: number } };
      };
      expect(statusJson.machine.dispatch_gate.blocked).toBe(true);
      expect(statusJson.machine.dispatch_gate.remaining_pct).toBe(5);

      // 未带 --force 派发被 409 拒绝
      const blockedCreate = await runMb(["task", "create", "vm-cli", "Blocked task"]);
      expect(blockedCreate.status).toBe(1);
      expect(blockedCreate.stderr).toContain("QUOTA_DISPATCH_BLOCKED");

      // --force 派发成功
      const forcedCreate = await runMb(["task", "create", "vm-cli", "Forced task", "--force"]);
      expect(forcedCreate.status).toBe(0);
      expect(JSON.parse(forcedCreate.stdout).task.forced).toBe(true);

      // mb quota policy 调整阈值到 3% 并测试 --pause / --resume
      const lowerRes = await runMb(["quota", "policy", "vm-cli", "--stop-below", "3"]);
      expect(lowerRes.status).toBe(0);
      expect(JSON.parse(lowerRes.stdout).machine.dispatch_gate.blocked).toBe(false);

      const pauseRes = await runMb(["quota", "policy", "vm-cli", "--pause", "--reason", "manual"]);
      expect(pauseRes.status).toBe(0);
      expect(JSON.parse(pauseRes.stdout).machine.dispatch_gate.blocked).toBe(true);

      const resumeRes = await runMb(["quota", "policy", "vm-cli", "--resume"]);
      expect(resumeRes.status).toBe(0);
      expect(JSON.parse(resumeRes.stdout).machine.dispatch_gate.blocked).toBe(false);
    } finally {
      server.stop(true);
    }
  });
});
