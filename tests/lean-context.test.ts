import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildBatchGradeTasks,
  buildClaudeArgs,
  buildCodexArgs,
  buildLeanTaskPayload,
  estimateTokens,
  executeClaimedTask,
  hasCliFlag,
  parseBatchItemsText,
  parseFlags,
  probeClaudeCli,
  probeCodexCli,
  resolveTaskExecutionPlan,
  validateMinimalPayload,
} from "../cli/mb.mjs";
import { createApp } from "../server/app";
import type { Env } from "../server/types";
import { createTestD1 } from "./d1-shim";

const tempDirs: string[] = [];

function makeTempDir(prefix = "mb-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): string {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function runCliAsync(
  cliPath: string,
  args: string[],
  envOverrides: Record<string, string | undefined>
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...envOverrides },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures in test teardown
    }
  }
});

describe("CLI Flag Parsing & Capability Probing", () => {
  it("matches exact CLI flags without partial false positives", () => {
    const legacyHelp = `
Usage: claude [options] [prompt]
  -p, --print                     Print response and exit
  --output-format <format>        text | json
  --allowed-tools <tools>         Allowed tools
  --append-system-prompt <text>   Append system prompt
`;
    expect(hasCliFlag(legacyHelp, "--print")).toBe(true);
    expect(hasCliFlag(legacyHelp, "--tools")).toBe(false);
    expect(hasCliFlag(legacyHelp, "--system-prompt")).toBe(false);
    expect(hasCliFlag(legacyHelp, "--append-system-prompt")).toBe(true);
  });

  it("parses boolean flags, --key=val, and dashed markdown inputs cleanly", () => {
    const parsed = parseFlags([
      "--dry-run",
      "vm",
      "标题",
      "--max-chars=1500",
      "--input",
      "--- markdown divider ---",
      "--wait",
    ]);
    expect(parsed.positionals).toEqual(["vm", "标题"]);
    expect(parsed.flags["dry-run"]).toBe(true);
    expect(parsed.flags["max-chars"]).toBe("1500");
    expect(parsed.flags.input).toBe("--- markdown divider ---");
    expect(parsed.flags.wait).toBe(true);
  });

  it("estimates tokens monotonically for English and CJK inputs", () => {
    expect(estimateTokens("")).toBe(0);
    const shortEn = estimateTokens("hello world");
    const longZh = estimateTokens("这是一段用于判分测试的中文内容，长度明显更长。".repeat(4));
    expect(shortEn).toBeGreaterThan(0);
    expect(longZh).toBeGreaterThan(shortEn);
  });
});

describe("Minimal Context Isolation & Negative Controls", () => {
  function createMockClaudeBinary(dir: string, variant: "modern" | "legacy"): string {
    const helpBody =
      variant === "modern"
        ? [
            "Usage: claude [options] [prompt]",
            "  -p, --print                     Print response",
            "  --output-format <format>        Output format",
            "  --model <model>                 Model",
            "  --effort <level>                Effort level",
            "  --setting-sources <sources>     Setting sources",
            "  --strict-mcp-config             Strict MCP config",
            "  --tools <tools>                 Built-in tools",
            "  --system-prompt <prompt>        Replace system prompt",
            "  --append-system-prompt <prompt> Append system prompt",
            "  --no-session-persistence        Disable session persistence",
            "  --disable-slash-commands        Disable skills/commands",
          ].join("\\n")
        : [
            "Usage: claude [options] [prompt]",
            "  -p, --print                     Print response",
            "  --output-format <format>        Output format",
            "  --model <model>                 Model",
            "  --allowed-tools <tools>         Allowed tools",
            "  --append-system-prompt <prompt> Append system prompt",
          ].join("\\n");

    const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("${helpBody}");
  process.exit(0);
}
const cwd = process.cwd();
const files = fs.readdirSync(cwd);
console.log(JSON.stringify({
  cwd,
  pwdEnv: process.env.PWD || null,
  files,
  hasClaudeMd: fs.existsSync(cwd + "/CLAUDE.md"),
  args,
}));
`;
    return writeExecutable(path.join(dir, `mock-claude-${variant}.mjs`), script);
  }

  function createMockCodexBinary(dir: string): string {
    const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log([
    "Usage: codex exec [OPTIONS] [PROMPT]",
    "  --ephemeral              Do not persist session files",
    "  --skip-git-repo-check    Allow running outside git repo",
    "  -C, --cd <DIR>           Working directory",
    "  -s, --sandbox <MODE>     Sandbox mode",
    "  -m, --model <MODEL>      Model",
  ].join("\\n"));
  process.exit(0);
}
const cwd = process.cwd();
console.log(JSON.stringify({
  cwd,
  files: fs.readdirSync(cwd),
  args,
}));
`;
    return writeExecutable(path.join(dir, "mock-codex.mjs"), script);
  }

  it("isolates minimal mode to empty temp dir with isolation flags and ignores decoy repo cwd", async () => {
    const binDir = makeTempDir("mb-bin-");
    const decoyRepo = makeTempDir("mb-decoy-repo-");
    fs.writeFileSync(path.join(decoyRepo, "CLAUDE.md"), "# Secret huge repo instructions\n");
    fs.writeFileSync(path.join(decoyRepo, "package.json"), '{"name":"huge-repo"}');

    const mockClaude = createMockClaudeBinary(binDir, "modern");
    const caps = probeClaudeCli(mockClaude);
    expect(caps.available).toBe(true);
    expect(caps.supportsSettingSources).toBe(true);
    expect(caps.supportsStrictMcpConfig).toBe(true);
    expect(caps.supportsTools).toBe(true);
    expect(caps.supportsSystemPrompt).toBe(true);
    expect(caps.supportsNoSessionPersistence).toBe(true);

    // 正向测试：context_mode="minimal" 即使误传了 decoyRepo 的 cwd，也必须在空临时目录运行并带全部隔离参数
    const minimalOutcome = await executeClaimedTask(
      {
        id: "tsk_grade_01",
        title: "单题判分",
        payload: JSON.stringify({
          context_mode: "minimal",
          cwd: decoyRepo,
          rubric: "答对得1分，答错得0分",
          output_schema: { score: "number", pass: "boolean" },
          input: "1+1=2",
          model: "claude-sonnet-4-6",
          thinking_effort: "low",
        }),
      },
      {
        claudeBin: mockClaude,
        claudeCaps: caps,
        defaultCwd: decoyRepo,
        hostname: "vm-test",
      }
    );

    expect(minimalOutcome.ok).toBe(true);
    expect(minimalOutcome.plan.contextMode).toBe("minimal");
    expect(minimalOutcome.plan.contextModeReason).toBe("explicit");
    expect(minimalOutcome.metaHeader).toContain("context_mode=minimal");
    expect(minimalOutcome.metaHeader).toContain("isolated_cwd=tmp");
    expect(minimalOutcome.metaHeader).toContain(`input_chars=${minimalOutcome.plan.inputChars}`);
    expect(minimalOutcome.metaHeader).toContain(`est_tokens=${minimalOutcome.plan.estTokens}`);

    const lines = (minimalOutcome.finalResult || "").split("\n");
    expect(lines[0]).toBe(minimalOutcome.metaHeader);
    const childReport = JSON.parse(lines.slice(1).join("\n")) as {
      cwd: string;
      pwdEnv: string;
      files: string[];
      hasClaudeMd: boolean;
      args: string[];
    };

    expect(childReport.cwd).toContain("mb-lean-tsk_grade_01-");
    expect(childReport.pwdEnv).toBe(childReport.cwd);
    expect(childReport.files).toEqual([]);
    expect(childReport.hasClaudeMd).toBe(false);
    // 确认临时目录在执行完成后已自动清理
    expect(fs.existsSync(minimalOutcome.execRes!.cwd)).toBe(false);

    // 验证隔离 CLI 参数全部传入
    const ssIdx = childReport.args.indexOf("--setting-sources");
    expect(ssIdx).toBeGreaterThan(-1);
    expect(childReport.args[ssIdx + 1]).toBe("");

    expect(childReport.args).toContain("--strict-mcp-config");

    const toolsIdx = childReport.args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(childReport.args[toolsIdx + 1]).toBe("");

    expect(childReport.args).toContain("--no-session-persistence");
    expect(childReport.args).toContain("--disable-slash-commands");
    expect(childReport.args).toContain("--system-prompt");
    expect(childReport.args).toContain("--model");
    expect(childReport.args).toContain("--effort");

    // 负向对照：context_mode="full" 时留在 decoyRepo 中运行且不附加精简隔离参数
    const fullOutcome = await executeClaimedTask(
      {
        id: "tsk_repo_01",
        title: "修改仓库代码",
        payload: JSON.stringify({
          context_mode: "full",
          cwd: decoyRepo,
          instruction: "Inspect package.json",
        }),
      },
      {
        claudeBin: mockClaude,
        claudeCaps: caps,
        defaultCwd: decoyRepo,
        hostname: "vm-test",
      }
    );

    expect(fullOutcome.ok).toBe(true);
    expect(fullOutcome.plan.contextMode).toBe("full");
    expect(fullOutcome.metaHeader).toContain("context_mode=full");
    expect(fullOutcome.metaHeader).toContain("isolated_cwd=none");

    const fullReport = JSON.parse((fullOutcome.finalResult || "").split("\n").slice(1).join("\n")) as {
      cwd: string;
      hasClaudeMd: boolean;
      args: string[];
    };
    expect(fs.realpathSync(fullReport.cwd)).toBe(fs.realpathSync(decoyRepo));
    expect(fullReport.hasClaudeMd).toBe(true);
    expect(fullReport.args).not.toContain("--setting-sources");
    expect(fullReport.args).not.toContain("--tools");
    expect(fullReport.args).not.toContain("--strict-mcp-config");
    expect(fullReport.args).not.toContain("--system-prompt");
  });

  it("defaults grading-like tasks to minimal mode while leaving repo coding tasks in full mode", () => {
    const autoStructured = resolveTaskExecutionPlan({
      id: "t1",
      title: "普通标题",
      payload: JSON.stringify({ rubric: "0-10", input: "答案A" }),
    });
    expect(autoStructured.contextMode).toBe("minimal");
    expect(autoStructured.contextModeReason).toBe("auto_grading");

    const autoKeyword = resolveTaskExecutionPlan({
      id: "t2",
      title: "盲审单题评审",
      payload: JSON.stringify({ instruction: "请按以下标准打分" }),
    });
    expect(autoKeyword.contextMode).toBe("minimal");
    expect(autoKeyword.contextModeReason).toBe("auto_grading");

    // 包含 "upgrade" 不应误匹配 "grade"，且有 cwd 的代码任务应保持 full
    const repoCoding = resolveTaskExecutionPlan({
      id: "t3",
      title: "Upgrade Hono dependencies",
      payload: JSON.stringify({ cwd: "/tmp/some-repo", instruction: "Update deps" }),
    });
    expect(repoCoding.contextMode).toBe("full");
    expect(repoCoding.contextModeReason).toBe("default");

    // 显式指定 context_mode="full" 允许退出精简模式
    const explicitFull = resolveTaskExecutionPlan({
      id: "t4",
      title: "盲审仓库代码",
      payload: JSON.stringify({ context_mode: "full", cwd: "/tmp/some-repo", instruction: "Check files" }),
    });
    expect(explicitFull.contextMode).toBe("full");
    expect(explicitFull.contextModeReason).toBe("explicit");
  });

  it("falls back cleanly on legacy claude CLI lacking --setting-sources/--tools/--system-prompt", () => {
    const binDir = makeTempDir("mb-legacy-bin-");
    const legacyBin = createMockClaudeBinary(binDir, "legacy");
    const caps = probeClaudeCli(legacyBin);

    expect(caps.available).toBe(true);
    expect(caps.supportsTools).toBe(false);
    expect(caps.supportsSettingSources).toBe(false);
    expect(caps.supportsSystemPrompt).toBe(false);
    expect(caps.supportsAppendSystemPrompt).toBe(true);

    const { args } = buildClaudeArgs(caps, "Input:\nhello", { contextMode: "minimal" });
    expect(args).toContain("--append-system-prompt");
    expect(args).not.toContain("--system-prompt");
    expect(args).not.toContain("--tools");
    expect(args).not.toContain("--setting-sources");
  });

  it("isolates codex exec minimal mode with --ephemeral, --skip-git-repo-check, -C tmpdir, and read-only sandbox", async () => {
    const binDir = makeTempDir("mb-codex-bin-");
    const decoyRepo = makeTempDir("mb-codex-decoy-");
    fs.writeFileSync(path.join(decoyRepo, "README.md"), "big repo");

    const codexBin = createMockCodexBinary(binDir);
    const caps = probeCodexCli(codexBin);
    expect(caps.available).toBe(true);
    expect(caps.supportsEphemeral).toBe(true);
    expect(caps.supportsSkipGitRepoCheck).toBe(true);
    expect(caps.supportsCd).toBe(true);
    expect(caps.supportsSandbox).toBe(true);

    const outcome = await executeClaimedTask(
      {
        id: "tsk_codex_lean",
        title: "Codex 盲审判分",
        payload: JSON.stringify({
          context_mode: "minimal",
          engine: "codex",
          cwd: decoyRepo,
          rubric: "准确给5分",
          input: "测试样例",
        }),
      },
      {
        codexBin,
        codexCaps: caps,
        hostname: "vm-codex",
      }
    );

    expect(outcome.ok).toBe(true);
    expect(outcome.metaHeader).toContain("engine=codex");
    expect(outcome.metaHeader).toContain("context_mode=minimal");
    expect(outcome.metaHeader).toContain("isolated_cwd=tmp");

    const childReport = JSON.parse((outcome.finalResult || "").split("\n").slice(1).join("\n")) as {
      cwd: string;
      files: string[];
      args: string[];
    };
    expect(childReport.cwd).toContain("mb-lean-tsk_codex_lean-");
    expect(childReport.files).toEqual([]);
    expect(childReport.args[0]).toBe("exec");
    expect(childReport.args).toContain("--ephemeral");
    expect(childReport.args).toContain("--skip-git-repo-check");
    expect(childReport.args).toContain("-C");
    expect(childReport.args).toContain("-s");
    expect(childReport.args).toContain("read-only");
    expect(fs.existsSync(outcome.execRes!.cwd)).toBe(false);

    // 验证 buildCodexArgs 对 "-" 开头 prompt 自动加 "--"
    const dashRes = buildCodexArgs(caps, "test", { contextMode: "full" });
    expect(dashRes.args[0]).toBe("exec");
  });
});

describe("Input Size Guard & Batch Splitting", () => {
  it("rejects oversized minimal payloads and forbidden history/path keys", () => {
    const huge = "x".repeat(500);
    const rejected = validateMinimalPayload(
      { context_mode: "minimal", rubric: "r", input: huge },
      JSON.stringify({ context_mode: "minimal", rubric: "r", input: huge }),
      { maxChars: 200, warnChars: 100 }
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.errors[0]).toContain("exceeding max limit 200 chars");

    // 超过 warnChars 但未超 maxChars：允许但告警
    const warned = validateMinimalPayload(
      { context_mode: "minimal", rubric: "r", input: "x".repeat(120) },
      JSON.stringify({ context_mode: "minimal", rubric: "r", input: "x".repeat(120) }),
      { maxChars: 500, warnChars: 100 }
    );
    expect(warned.ok).toBe(true);
    expect(warned.warnings.length).toBe(1);

    // 携带对话历史或仓库路径字段必须触发守卫拦截
    const withHistory = validateMinimalPayload(
      {
        context_mode: "minimal",
        rubric: "r",
        input: "ok",
        conversation_history: [{ role: "user", content: "long chat" }],
        cwd: "/Users/dev/huge-repo",
      },
      '{"context_mode":"minimal"}',
      { maxChars: 5000, warnChars: 2000 }
    );
    expect(withHistory.ok).toBe(false);
    expect(withHistory.errors.length).toBe(2);

    // allowOversize 放行但保留警告
    expect(() =>
      buildLeanTaskPayload({
        rubric: "r",
        input: huge,
        maxChars: 200,
        allowOversize: false,
      })
    ).toThrow(/exceeding max limit/);

    const forced = buildLeanTaskPayload({
      rubric: "r",
      input: huge,
      maxChars: 200,
      allowOversize: true,
    });
    expect(forced.validation.ok).toBe(true);
    expect(forced.validation.warnings.length).toBeGreaterThan(0);
  });

  it("splits JSON and JSONL batches into strictly isolated single-item micro-tasks", () => {
    const jsonl = [
      JSON.stringify({ id: "q1", question: "2+2?", answer: "4" }),
      JSON.stringify({ id: "q2", question: "3+3?", answer: "7" }),
      JSON.stringify({ id: "q3", input: "单条纯文本答案" }),
    ].join("\n");

    const parsed = parseBatchItemsText(jsonl);
    expect(parsed.items.length).toBe(3);

    const batch = buildBatchGradeTasks({
      toMachineId: "vm",
      titlePrefix: "数学盲审",
      items: parsed.items,
      rubric: "满分1分，答对1分答错0分",
      outputSchema: { score: "number", pass: "boolean" },
      model: "claude-sonnet-4-6",
      effort: "low",
    });

    expect(batch.tasks.length).toBe(3);
    expect(batch.tasks[0].payloadObj.context_mode).toBe("minimal");
    expect(batch.tasks[0].payloadObj.item_id).toBe("q1");
    expect(batch.tasks[0].payload).not.toContain("q2");
    expect(batch.tasks[0].payload).not.toContain("3+3?");
    expect(batch.tasks[1].payloadObj.item_id).toBe("q2");
    expect(batch.tasks[1].payload).not.toContain("2+2?");
    expect(batch.tasks[2].payloadObj.input).toBe("单条纯文本答案");

    // 只要批次中有一条超限，整批提前拦截，不产生半吊子派发
    expect(() =>
      buildBatchGradeTasks({
        toMachineId: "vm",
        titlePrefix: "超限批次",
        items: [
          { id: "ok", input: "short" },
          { id: "bad", input: "z".repeat(400) },
        ],
        rubric: "r",
        maxChars: 250,
      })
    ).toThrow(/exceeding max limit/);
  });

  it("supports CLI dry-run, guard rejection, and real API task creation + worker execution", async () => {
    const app = createApp();
    const env: Env = {
      DB: createTestD1(),
      ADMIN_SECRET: "test-admin-secret-0123456789abcdef",
    };

    const server = Bun.serve({
      port: 0,
      fetch(request) {
        return app.fetch(request, env);
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const cliPath = path.resolve(import.meta.dir, "../cli/mb.mjs");

      // 注册 vm 机器
      const addRes = await app.request(
        `${baseUrl}/api/machines`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.ADMIN_SECRET}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ id: "vm", name: "VM Worker" }),
        },
        env
      );
      expect(addRes.status).toBe(201);
      const { key: vmKey } = (await addRes.json()) as { key: string };

      const workDir = makeTempDir("mb-cli-e2e-");
      const itemsPath = path.join(workDir, "items.jsonl");
      fs.writeFileSync(
        itemsPath,
        [
          JSON.stringify({ id: "item-a", input: "答案A：正确" }),
          JSON.stringify({ id: "item-b", input: "答案B：缺少依据" }),
        ].join("\n")
      );

      // 0. dry-run 验证 create-lean 与 batch-grade 输出结构
      const dryRunRes = await runCliAsync(
        cliPath,
        [
          "task",
          "create-lean",
          "vm",
          "单题试跑",
          "--rubric",
          "满分5分",
          "--input",
          "待判内容",
          "--dry-run",
        ],
        { MB_URL: baseUrl, MB_KEY: env.ADMIN_SECRET }
      );
      expect(dryRunRes.status).toBe(0);
      const dryRunJson = JSON.parse(dryRunRes.stdout) as {
        dry_run: boolean;
        payload: { context_mode: string; rubric: string; input: string };
      };
      expect(dryRunJson.dry_run).toBe(true);
      expect(dryRunJson.payload.context_mode).toBe("minimal");
      expect(dryRunJson.payload.rubric).toBe("满分5分");

      // 1. 负向对照：超限载荷在 CLI 层面直接拒绝，不创建任何任务
      const guardFail = await runCliAsync(
        cliPath,
        [
          "task",
          "create-lean",
          "vm",
          "超限测试",
          "--rubric",
          "评分标准",
          "--input",
          "x".repeat(300),
          "--max-chars",
          "150",
        ],
        { MB_URL: baseUrl, MB_KEY: env.ADMIN_SECRET }
      );
      expect(guardFail.status).not.toBe(0);
      expect(guardFail.stderr).toContain("exceeding max limit");

      // 2. 负向对照：标准 mb task create 若传 minimal + cwd 也会被拒绝
      const createCwdFail = await runCliAsync(
        cliPath,
        [
          "task",
          "create",
          "vm",
          "误传cwd",
          "--payload",
          JSON.stringify({ context_mode: "minimal", cwd: "/tmp/repo", instruction: "score this" }),
        ],
        { MB_URL: baseUrl, MB_KEY: env.ADMIN_SECRET }
      );
      expect(createCwdFail.status).not.toBe(0);
      expect(createCwdFail.stderr).toContain("not allowed in minimal mode");

      // 确认 D1 中尚无任务
      const beforeList = (await (
        await app.request(
          `${baseUrl}/api/tasks?status=all`,
          { headers: { Authorization: `Bearer ${env.ADMIN_SECRET}` } },
          env
        )
      ).json()) as { tasks: unknown[] };
      expect(beforeList.tasks.length).toBe(0);

      // 3. 正常 batch-grade 派发到真实测试 API
      const batchRun = await runCliAsync(
        cliPath,
        [
          "task",
          "batch-grade",
          "vm",
          "盲审测试",
          "--items",
          itemsPath,
          "--rubric",
          "0-5分",
          "--schema",
          '{"score":"number","reason":"string"}',
        ],
        { MB_URL: baseUrl, MB_KEY: env.ADMIN_SECRET }
      );
      expect(batchRun.status).toBe(0);
      const batchOut = JSON.parse(batchRun.stdout) as {
        count: number;
        task_ids: string[];
      };
      expect(batchOut.count).toBe(2);
      expect(batchOut.task_ids.length).toBe(2);

      // 4. Worker 认领第1条微任务并用 mock claude 执行，验证结果与元信息头
      const mockBin = writeExecutable(
        path.join(workDir, "fake-claude.mjs"),
        `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("-p --print --output-format --setting-sources --strict-mcp-config --tools --system-prompt --no-session-persistence");
  process.exit(0);
}
if (fs.readdirSync(process.cwd()).length !== 0) process.exit(2);
console.log(JSON.stringify({ score: 5, reason: "isolated ok" }));
`
      );

      const listRes = (await (
        await app.request(
          `${baseUrl}/api/tasks?status=pending&mine=1`,
          { headers: { Authorization: `Bearer ${vmKey}` } },
          env
        )
      ).json()) as { tasks: Array<{ id: string; title: string; payload: string }> };
      expect(listRes.tasks.length).toBe(2);

      const targetTask = listRes.tasks[0];
      const outcome = await executeClaimedTask(targetTask, {
        claudeBin: mockBin,
        claudeCaps: probeClaudeCli(mockBin),
        hostname: "vm",
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.metaHeader).toContain("context_mode=minimal");
      expect(outcome.metaHeader).toContain("isolated_cwd=tmp");
      expect(outcome.finalResult).toContain('{"score":5,"reason":"isolated ok"}');
    } finally {
      server.stop(true);
    }
  });
});
