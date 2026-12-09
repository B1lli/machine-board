export const DEFAULT_MINIMAL_WARN_CHARS: number;
export const DEFAULT_MINIMAL_MAX_CHARS: number;
export const DEFAULT_MINIMAL_SYSTEM_PROMPT: string;
export const DEFAULT_LEAN_OUTPUT_SCHEMA: {
  score: string;
  pass: string;
  reason: string;
};

export interface ClaudeCliCaps {
  available: boolean;
  supportsModel: boolean;
  supportsEffort: boolean;
  supportsOutputFormat: boolean;
  supportsSettingSources: boolean;
  supportsStrictMcpConfig: boolean;
  supportsTools: boolean;
  supportsSystemPrompt: boolean;
  supportsAppendSystemPrompt: boolean;
  supportsNoSessionPersistence: boolean;
  supportsDisableSlashCommands: boolean;
}

export interface CodexCliCaps {
  available: boolean;
  supportsEphemeral: boolean;
  supportsSkipGitRepoCheck: boolean;
  supportsCd: boolean;
  supportsSandbox: boolean;
  supportsModel: boolean;
  supportsEffort?: boolean;
  supportsOutputLastMessage?: boolean;
}

export interface TaskExecutionPlan {
  taskId: string;
  engine: "claude" | "codex";
  contextMode: "minimal" | "full";
  contextModeReason: "explicit" | "auto_grading" | "default";
  systemPrompt: string | null;
  promptText: string;
  requestedCwd: string | null;
  model: string | null;
  effort: string | null;
  inputChars: number;
  estTokens: number;
  oversizeWarn: boolean;
}

export interface MinimalValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    payloadChars: number;
    promptChars: number;
    estTokens: number;
    warnChars: number;
    maxChars: number;
  };
}

export interface RunnerExecResult {
  ok: boolean;
  error: string | null;
  stdout: string;
  stderr: string;
  applied: {
    model: string | null;
    effort: string | null;
    isolationFlags: string[];
  };
  args: string[];
  cwd: string;
}

export function parseFlags(args: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
};

export function hasCliFlag(helpText: string, flag: string): boolean;
export function estimateTokens(text: string): number;
export function createIsolatedTaskDir(taskId?: string): string;
export function probeClaudeCli(claudeBin: string): ClaudeCliCaps;
export function probeCodexCli(codexBin: string): CodexCliCaps;
export function isGradingLikeTask(
  task: { id?: string; title?: string; payload?: string } | null | undefined,
  parsed: Record<string, unknown> | null | undefined
): boolean;
export function buildPromptText(
  task: { title?: string; payload?: string } | null | undefined,
  parsed: Record<string, unknown> | null | undefined,
  contextMode?: "minimal" | "full"
): string;
export function resolveTaskExecutionPlan(
  task: { id?: string; title?: string; payload?: string | Record<string, unknown> },
  options?: { defaultEngine?: string; defaultCwd?: string; warnChars?: number }
): TaskExecutionPlan;
export function buildClaudeArgs(
  caps: ClaudeCliCaps,
  prompt: string,
  options?: {
    contextMode?: "minimal" | "full";
    systemPrompt?: string | null;
    model?: string | null;
    effort?: string | null;
    cwd?: string;
  }
): {
  args: string[];
  effectivePrompt: string;
  applied: { model: string | null; effort: string | null; isolationFlags: string[] };
};
export function buildCodexArgs(
  caps: CodexCliCaps,
  prompt: string,
  options?: {
    contextMode?: "minimal" | "full";
    systemPrompt?: string | null;
    model?: string | null;
    effort?: string | null;
    sandbox?: string | null;
    outputFile?: string | null;
    cwd?: string | null;
  }
): {
  args: string[];
  effectivePrompt: string;
  applied: { model: string | null; effort: string | null; isolationFlags: string[] };
};
export function runClaudeTask(
  claudeBin: string,
  caps: ClaudeCliCaps,
  prompt: string,
  options?: {
    taskId?: string;
    contextMode?: "minimal" | "full";
    systemPrompt?: string | null;
    model?: string | null;
    effort?: string | null;
    cwd?: string | null;
    timeoutMs?: number;
  }
): Promise<RunnerExecResult>;
export function runCodexTask(
  codexBin: string,
  caps: CodexCliCaps,
  prompt: string,
  options?: {
    taskId?: string;
    contextMode?: "minimal" | "full";
    systemPrompt?: string | null;
    model?: string | null;
    effort?: string | null;
    sandbox?: string | null;
    outputFile?: string | null;
    cwd?: string | null;
    timeoutMs?: number;
  }
): Promise<RunnerExecResult>;
export function formatTaskMetaHeader(
  plan: TaskExecutionPlan,
  execRes: RunnerExecResult | null,
  hostname?: string
): string;
export function executeClaimedTask(
  task: { id: string; title: string; payload: string },
  runtime: {
    claudeBin?: string;
    claudeCaps?: ClaudeCliCaps;
    codexBin?: string;
    codexCaps?: CodexCliCaps | null;
    codexSandbox?: string;
    defaultEngine?: string;
    defaultCwd?: string;
    warnChars?: number;
    timeoutMs?: number;
    hostname?: string;
  }
): Promise<{
  ok: boolean;
  plan: TaskExecutionPlan;
  execRes: RunnerExecResult | null;
  metaHeader: string;
  error: string | null;
  finalResult: string | null;
}>;
export function validateMinimalPayload(
  payloadObj: Record<string, unknown> | null,
  rawPayloadStr: string,
  options?: {
    title?: string;
    warnChars?: number | string | boolean;
    maxChars?: number | string | boolean;
    maxTokens?: number | string | boolean;
    allowOversize?: boolean;
  }
): MinimalValidationResult;
export function buildLeanTaskPayload(params: {
  rubric: unknown;
  input: unknown;
  outputSchema?: unknown;
  instruction?: string;
  itemId?: string;
  model?: string;
  effort?: string;
  engine?: string;
  systemPrompt?: string;
  title?: string;
  warnChars?: number | string | boolean;
  maxChars?: number | string | boolean;
  maxTokens?: number | string | boolean;
  allowOversize?: boolean;
}): {
  payloadObj: Record<string, unknown>;
  payloadStr: string;
  validation: MinimalValidationResult;
};
export function parseBatchItemsText(rawText: string): {
  items: unknown[];
  sharedRubric?: unknown;
  sharedSchema?: unknown;
};
export function buildBatchGradeTasks(params: {
  toMachineId?: string | null;
  titlePrefix?: string;
  items: unknown[];
  rubric?: unknown;
  outputSchema?: unknown;
  instruction?: string;
  model?: string;
  effort?: string;
  engine?: string;
  priority?: number;
  systemPrompt?: string;
  warnChars?: number | string | boolean;
  maxChars?: number | string | boolean;
  maxTokens?: number | string | boolean;
  allowOversize?: boolean;
}): {
  tasks: Array<{
    item_id: string;
    to_machine_id: string | null;
    title: string;
    payload: string;
    payloadObj: Record<string, unknown>;
    priority: number;
    stats: MinimalValidationResult["stats"];
  }>;
  totalChars: number;
  totalEstTokens: number;
  warnings: string[];
};

export interface CliQuotaEntry {
  provider: string;
  remaining_pct: number | null;
  used_pct: number | null;
  window_label: string;
  reset_at: string | null;
  status: "ok" | "low" | "exhausted";
  reported_at: string;
}

export function normalizeCliQuotaEntry(
  raw: unknown,
  defaultProvider?: string,
  nowMs?: number
): CliQuotaEntry | null;
export function normalizeCliQuotaPayload(
  parsed: unknown,
  defaultProvider?: string,
  nowMs?: number
): CliQuotaEntry[];
export function parseCodexRolloutContent(
  content: string,
  nowMs?: number
): CliQuotaEntry | null;
export function readBuiltinCodexQuota(
  codexHomeOverride?: string,
  nowMs?: number
): CliQuotaEntry | null;
export function runQuotaCommand(
  quotaCmd: string,
  defaultProvider?: string,
  nowMs?: number
): CliQuotaEntry[];
export function collectQuotaTelemetry(options?: {
  execEngine?: string;
  quotaCmd?: string;
  codexHome?: string;
  nowMs?: number;
  onWarn?: (msg: string) => void;
}): CliQuotaEntry[];
