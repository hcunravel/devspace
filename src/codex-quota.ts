import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { withAutomaticRecovery } from "./workflow-errors.js";

export interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface CodexRateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
}

export interface CodexTaskDemand {
  size: "small" | "medium" | "large";
  estimatedFiles: number;
  requiredPrimaryRemainingPercent: number;
  requiredSecondaryRemainingPercent: number;
  basis: string[];
}

export interface CodexQuotaAssessment {
  verdict: "READY" | "CAUTION" | "BLOCKED" | "UNAVAILABLE";
  source: "codex-app-server" | "unavailable";
  model?: string;
  thinking?: string;
  primaryUsedPercent?: number;
  primaryRemainingPercent?: number;
  primaryResetsAt?: number | null;
  secondaryUsedPercent?: number;
  secondaryRemainingPercent?: number;
  secondaryResetsAt?: number | null;
  demand: CodexTaskDemand;
  reasons: string[];
  error?: string;
}

export type CodexAcceptanceRisk = "low" | "medium" | "high";

export interface CodexAcceptanceRoute {
  risk: CodexAcceptanceRisk;
  model: string;
  thinking: string;
  minimumModel: string;
  minimumThinking: string;
  reasons: string[];
}

export interface CodexWorkflowBudget {
  implementation: {
    model?: string;
    thinking?: string;
    demand: CodexTaskDemand;
  };
  acceptance: {
    risk: CodexAcceptanceRisk;
    model: string;
    thinking: string;
    demand: CodexTaskDemand;
    reasons: string[];
  };
  repairReserve: {
    primaryPercent: number;
    secondaryPercent: number;
    basis: string;
  };
  totalRequiredPrimaryRemainingPercent: number;
  totalRequiredSecondaryRemainingPercent: number;
}

export interface CodexWorkflowBudgetAssessment {
  verdict: "READY" | "CAUTION" | "BLOCKED" | "UNAVAILABLE";
  source: "codex-app-server" | "unavailable";
  primaryRemainingPercent?: number;
  primaryResetsAt?: number | null;
  secondaryRemainingPercent?: number;
  secondaryResetsAt?: number | null;
  budget: CodexWorkflowBudget;
  reasons: string[];
  error?: string;
}

export interface CodexQuotaPreflightInput {
  workspaceId: string;
  taskContent: string;
  model?: string;
  thinking?: string;
}

export class CodexQuotaPreflightCache {
  private readonly entries = new Map<string, { assessment: CodexQuotaAssessment; expiresAt: number }>();

  constructor(private readonly ttlMs = 2 * 60 * 1_000) {}

  async assess(
    input: CodexQuotaPreflightInput,
    load: (input: Omit<CodexQuotaPreflightInput, "workspaceId">) => Promise<CodexQuotaAssessment> = checkCodexQuota,
    now = Date.now(),
  ): Promise<{ assessment: CodexQuotaAssessment; reused: boolean }> {
    const key = quotaPreflightKey(input);
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) return { assessment: cached.assessment, reused: true };
    if (cached) this.entries.delete(key);
    const assessment = await load({ taskContent: input.taskContent, model: input.model, thinking: input.thinking });
    this.entries.set(key, { assessment, expiresAt: now + this.ttlMs });
    return { assessment, reused: false };
  }
}

export class CodexWorkflowBudgetPreflightCache {
  private readonly entries = new Map<string, {
    assessment: CodexWorkflowBudgetAssessment;
    expiresAt: number;
  }>();

  constructor(private readonly ttlMs = 2 * 60 * 1_000) {}

  async assess(
    input: CodexQuotaPreflightInput,
    load: (
      input: Omit<CodexQuotaPreflightInput, "workspaceId">,
    ) => Promise<CodexWorkflowBudgetAssessment> = checkCodexWorkflowBudget,
    now = Date.now(),
  ): Promise<{ assessment: CodexWorkflowBudgetAssessment; reused: boolean }> {
    const key = quotaPreflightKey(input);
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > now) {
      return { assessment: cached.assessment, reused: true };
    }
    if (cached) this.entries.delete(key);
    const assessment = await load({
      taskContent: input.taskContent,
      model: input.model,
      thinking: input.thinking,
    });
    this.entries.set(key, { assessment, expiresAt: now + this.ttlMs });
    return { assessment, reused: false };
  }
}

function quotaPreflightKey(input: CodexQuotaPreflightInput): string {
  return createHash("sha256")
    .update(input.workspaceId).update("\0")
    .update(input.model ?? "").update("\0")
    .update(input.thinking ?? "").update("\0")
    .update(input.taskContent)
    .digest("hex");
}

interface JsonRpcResponse {
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export async function readCodexRateLimits(input: {
  command?: string;
  timeoutMs?: number;
} = {}): Promise<CodexRateLimitSnapshot> {
  const command = input.command ?? process.env.CODEX_COMMAND ?? "codex";
  const timeoutMs = input.timeoutMs ?? 8_000;

  return await new Promise<CodexRateLimitSnapshot>((resolve, reject) => {
    const child = spawn(command, ["app-server", "--stdio"], {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settled = false;
    let stdoutBuffer = "";
    let stderr = "";

    const finish = (error?: Error, snapshot?: CodexRateLimitSnapshot): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      if (error) reject(error);
      else resolve(snapshot!);
    };

    const send = (value: unknown): void => {
      child.stdin.write(`${JSON.stringify(value)}\n`);
    };

    const handleLine = (line: string): void => {
      if (!line.trim()) return;
      let response: JsonRpcResponse;
      try {
        response = JSON.parse(line) as JsonRpcResponse;
      } catch {
        return;
      }

      if (response.id === 1 && response.result) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read", params: null });
        return;
      }

      if (response.id !== 2) return;
      if (response.error) {
        finish(new Error(`Codex rate-limit request failed: ${response.error.message ?? response.error.code ?? "unknown error"}`));
        return;
      }
      const result = response.result as { rateLimits?: CodexRateLimitSnapshot } | undefined;
      if (!result?.rateLimits) {
        finish(new Error("Codex rate-limit response did not include rateLimits."));
        return;
      }
      finish(undefined, result.rateLimits);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timed out reading Codex rate limits after ${timeoutMs}ms.${stderr ? ` ${stderr.slice(-400)}` : ""}`));
    }, timeoutMs);

    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (!settled) {
        finish(new Error(`Codex app-server exited before returning rate limits (code ${code ?? "unknown"}).${stderr ? ` ${stderr.slice(-400)}` : ""}`));
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });

    send({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "devspace-lab", version: "1.0.0" },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

export function estimateCodexTaskDemand(input: {
  taskContent: string;
  model?: string;
  thinking?: string;
}): CodexTaskDemand {
  const paths = input.taskContent.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9_-]+/g) ?? [];
  const estimatedFiles = new Set(paths).size;
  const length = input.taskContent.length;
  const size: CodexTaskDemand["size"] = length <= 8_000 && estimatedFiles <= 3
    ? "small"
    : length <= 20_000 && estimatedFiles <= 8
      ? "medium"
      : "large";
  const base = size === "small" ? 12 : size === "medium" ? 24 : 40;
  const thinking = input.thinking?.toLowerCase() ?? "medium";
  const thinkingCost = ["ultra", "max", "xhigh"].includes(thinking)
    ? 14
    : thinking === "high"
      ? 8
      : thinking === "low"
        ? 0
        : 4;
  const model = input.model?.toLowerCase() ?? "";
  const modelCost = model.includes("sol") ? 5 : model.includes("terra") ? 3 : 0;
  const requiredPrimaryRemainingPercent = Math.min(70, base + thinkingCost + modelCost);
  const requiredSecondaryRemainingPercent = Math.max(6, Math.ceil(requiredPrimaryRemainingPercent * 0.5));

  return {
    size,
    estimatedFiles,
    requiredPrimaryRemainingPercent,
    requiredSecondaryRemainingPercent,
    basis: [
      `${size} task from task length and approximately ${estimatedFiles} referenced files`,
      `model=${input.model ?? "default"}`,
      `thinking=${input.thinking ?? "default"}`,
      "Demand is a conservative heuristic; Codex does not publish exact per-task quota cost.",
    ],
  };
}

export function routeCodexAcceptance(input: {
  taskContent: string;
  primaryRemainingPercent?: number;
}): CodexAcceptanceRoute {
  const text = input.taskContent.toLowerCase();
  const taskDemand = estimateCodexTaskDemand({ taskContent: input.taskContent });
  const highRisk = /(security|oauth|auth|permission|database|migration|runtime|cron|commit|workflow engine|trading|risk|account|安全|认证|权限|数据库|迁移|运行时|定时|提交|工作流核心|交易|风控|账户)/i.test(text);
  const mediumRisk = taskDemand.size !== "small" ||
    /(multi-file|cross-module|integration|多文件|跨模块|集成)/i.test(text);
  const risk: CodexAcceptanceRisk = highRisk ? "high" : mediumRisk ? "medium" : "low";
  const standard = risk === "high"
    ? { model: "gpt-5.6-terra", thinking: "high" }
    : risk === "medium"
      ? { model: "gpt-5.6-luna", thinking: "high" }
      : { model: "gpt-5.6-luna", thinking: "medium" };
  const minimum = risk === "high"
    ? { model: "gpt-5.6-terra", thinking: "medium" }
    : risk === "medium"
      ? { model: "gpt-5.6-luna", thinking: "medium" }
      : { model: "gpt-5.6-luna", thinking: "low" };
  const quotaTight = input.primaryRemainingPercent !== undefined &&
    input.primaryRemainingPercent < (risk === "high" ? 45 : risk === "medium" ? 35 : 25);
  return {
    risk,
    model: quotaTight ? minimum.model : standard.model,
    thinking: quotaTight ? minimum.thinking : standard.thinking,
    minimumModel: minimum.model,
    minimumThinking: minimum.thinking,
    reasons: [
      `${risk} acceptance risk from task scope and protected-domain markers.`,
      quotaTight
        ? "Five-hour quota is tight, so acceptance uses the risk-allowed minimum profile."
        : "Acceptance uses the standard profile for this risk tier.",
    ],
  };
}

export function planCodexWorkflowBudget(input: {
  taskContent: string;
  model?: string;
  thinking?: string;
  primaryRemainingPercent?: number;
}): CodexWorkflowBudget {
  const implementationDemand = estimateCodexTaskDemand(input);
  let acceptanceRoute = routeCodexAcceptance(input);
  let acceptanceDemand = estimateCodexTaskDemand({
    taskContent: acceptanceDemandText(input.taskContent),
    model: acceptanceRoute.model,
    thinking: acceptanceRoute.thinking,
  });
  const repairPrimary = Math.min(
    12,
    Math.max(3, Math.ceil(implementationDemand.requiredPrimaryRemainingPercent * 0.25)),
  );
  const repairSecondary = Math.min(
    6,
    Math.max(2, Math.ceil(implementationDemand.requiredSecondaryRemainingPercent * 0.25)),
  );
  const projectedPrimary =
    implementationDemand.requiredPrimaryRemainingPercent +
    acceptanceDemand.requiredPrimaryRemainingPercent +
    repairPrimary;
  if (
    input.primaryRemainingPercent !== undefined &&
    projectedPrimary > input.primaryRemainingPercent &&
    (
      acceptanceRoute.model !== acceptanceRoute.minimumModel ||
      acceptanceRoute.thinking !== acceptanceRoute.minimumThinking
    )
  ) {
    acceptanceRoute = {
      ...acceptanceRoute,
      model: acceptanceRoute.minimumModel,
      thinking: acceptanceRoute.minimumThinking,
      reasons: [
        ...acceptanceRoute.reasons,
        "The standard acceptance profile would exceed the full-workflow reserve, so routing used the risk-allowed minimum.",
      ],
    };
    acceptanceDemand = estimateCodexTaskDemand({
      taskContent: acceptanceDemandText(input.taskContent),
      model: acceptanceRoute.model,
      thinking: acceptanceRoute.thinking,
    });
  }
  return {
    implementation: {
      model: input.model,
      thinking: input.thinking,
      demand: implementationDemand,
    },
    acceptance: {
      risk: acceptanceRoute.risk,
      model: acceptanceRoute.model,
      thinking: acceptanceRoute.thinking,
      demand: acceptanceDemand,
      reasons: acceptanceRoute.reasons,
    },
    repairReserve: {
      primaryPercent: repairPrimary,
      secondaryPercent: repairSecondary,
      basis: "Reserves 25% of implementation demand, capped for one bounded repair attempt.",
    },
    totalRequiredPrimaryRemainingPercent:
      implementationDemand.requiredPrimaryRemainingPercent +
      acceptanceDemand.requiredPrimaryRemainingPercent +
      repairPrimary,
    totalRequiredSecondaryRemainingPercent:
      implementationDemand.requiredSecondaryRemainingPercent +
      acceptanceDemand.requiredSecondaryRemainingPercent +
      repairSecondary,
  };
}

export function assessCodexWorkflowBudget(input: {
  snapshot: CodexRateLimitSnapshot;
  taskContent: string;
  model?: string;
  thinking?: string;
}): CodexWorkflowBudgetAssessment {
  const windows = classifyRateLimitWindows(input.snapshot);
  const primaryRemaining = windows.fiveHour
    ? clampPercent(100 - windows.fiveHour.usedPercent)
    : undefined;
  const secondaryRemaining = windows.weekly
    ? clampPercent(100 - windows.weekly.usedPercent)
    : undefined;
  const budget = planCodexWorkflowBudget({
    ...input,
    primaryRemainingPercent: primaryRemaining,
  });
  if (!windows.fiveHour && !windows.weekly) {
    return {
      verdict: "UNAVAILABLE",
      source: "unavailable",
      budget,
      reasons: ["Codex did not return a usable rate-limit window."],
    };
  }

  const reasons: string[] = [];
  let verdict: CodexWorkflowBudgetAssessment["verdict"] = "READY";
  if (input.snapshot.rateLimitReachedType) {
    verdict = "BLOCKED";
    reasons.push(`Codex reports a reached rate limit: ${input.snapshot.rateLimitReachedType}.`);
  }
  if (
    primaryRemaining !== undefined &&
    primaryRemaining < budget.totalRequiredPrimaryRemainingPercent
  ) {
    verdict = "BLOCKED";
    reasons.push(
      `Five-hour quota has ${primaryRemaining}% remaining; the full workflow reserves ${budget.totalRequiredPrimaryRemainingPercent}%.`,
    );
  }
  if (
    secondaryRemaining !== undefined &&
    secondaryRemaining < budget.totalRequiredSecondaryRemainingPercent
  ) {
    verdict = "BLOCKED";
    reasons.push(
      `Weekly quota has ${secondaryRemaining}% remaining; the full workflow reserves ${budget.totalRequiredSecondaryRemainingPercent}%.`,
    );
  }
  if (verdict === "READY" && (
    (
      primaryRemaining !== undefined &&
      primaryRemaining < budget.totalRequiredPrimaryRemainingPercent + 10
    ) ||
    (
      secondaryRemaining !== undefined &&
      secondaryRemaining < budget.totalRequiredSecondaryRemainingPercent + 10
    )
  )) {
    verdict = "CAUTION";
    reasons.push("The full workflow fits but leaves less than a 10% safety margin.");
  }
  if (verdict === "READY") {
    reasons.push("Implementation, independent acceptance, and one bounded repair all fit inside the conservative reserve.");
  }
  reasons.push(...budget.acceptance.reasons);
  return {
    verdict,
    source: "codex-app-server",
    primaryRemainingPercent: primaryRemaining,
    primaryResetsAt: windows.fiveHour?.resetsAt,
    secondaryRemainingPercent: secondaryRemaining,
    secondaryResetsAt: windows.weekly?.resetsAt,
    budget,
    reasons,
  };
}

export async function checkCodexWorkflowBudget(input: {
  taskContent: string;
  model?: string;
  thinking?: string;
  command?: string;
}): Promise<CodexWorkflowBudgetAssessment> {
  try {
    const recovered = await withAutomaticRecovery(
      () => readCodexRateLimits({ command: input.command }),
      { maxRetries: 1, delayMs: 100 },
    );
    const assessment = assessCodexWorkflowBudget({
      ...input,
      snapshot: recovered.value,
    });
    if (recovered.recoveries.length > 0) {
      assessment.reasons.push(
        `Live quota read recovered after ${recovered.recoveries.length} transient failure(s).`,
      );
    }
    return assessment;
  } catch (error) {
    return {
      verdict: "UNAVAILABLE",
      source: "unavailable",
      budget: planCodexWorkflowBudget(input),
      reasons: ["Live Codex quota could not be read."],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function assessCodexQuota(input: {
  snapshot: CodexRateLimitSnapshot;
  taskContent: string;
  model?: string;
  thinking?: string;
}): CodexQuotaAssessment {
  const demand = estimateCodexTaskDemand(input);
  const windows = classifyRateLimitWindows(input.snapshot);
  if (!windows.fiveHour && !windows.weekly) {
    return {
      verdict: "UNAVAILABLE",
      source: "unavailable",
      model: input.model,
      thinking: input.thinking,
      demand,
      reasons: ["Codex did not return a usable rate-limit window."],
    };
  }

  const primaryRemaining = windows.fiveHour
    ? clampPercent(100 - windows.fiveHour.usedPercent)
    : undefined;
  const secondaryRemaining = windows.weekly
    ? clampPercent(100 - windows.weekly.usedPercent)
    : undefined;
  const reasons: string[] = [];
  let verdict: CodexQuotaAssessment["verdict"] = "READY";

  if (input.snapshot.rateLimitReachedType) {
    verdict = "BLOCKED";
    reasons.push(`Codex reports a reached rate limit: ${input.snapshot.rateLimitReachedType}.`);
  }
  if (primaryRemaining !== undefined && primaryRemaining < demand.requiredPrimaryRemainingPercent) {
    verdict = "BLOCKED";
    reasons.push(`Five-hour quota has ${primaryRemaining}% remaining; this task reserves ${demand.requiredPrimaryRemainingPercent}%.`);
  }
  if (secondaryRemaining !== undefined && secondaryRemaining < demand.requiredSecondaryRemainingPercent) {
    verdict = "BLOCKED";
    reasons.push(`Weekly quota has ${secondaryRemaining}% remaining; this task reserves ${demand.requiredSecondaryRemainingPercent}%.`);
  }
  if (verdict === "READY" && (
    (primaryRemaining !== undefined && primaryRemaining < demand.requiredPrimaryRemainingPercent + 10) ||
    (secondaryRemaining !== undefined && secondaryRemaining < demand.requiredSecondaryRemainingPercent + 10)
  )) {
    verdict = "CAUTION";
    reasons.push("Quota is above the hard reserve but leaves less than a 10% safety margin.");
  }
  if (verdict === "READY") {
    reasons.push(
      windows.fiveHour && windows.weekly
        ? "Both Codex quota windows exceed the conservative task reserve and safety margin."
        : "The available Codex quota window exceeds the conservative task reserve and safety margin.",
    );
  }

  return {
    verdict,
    source: "codex-app-server",
    model: input.model,
    thinking: input.thinking,
    primaryUsedPercent: windows.fiveHour?.usedPercent,
    primaryRemainingPercent: primaryRemaining,
    primaryResetsAt: windows.fiveHour?.resetsAt,
    secondaryUsedPercent: windows.weekly?.usedPercent,
    secondaryRemainingPercent: secondaryRemaining,
    secondaryResetsAt: windows.weekly?.resetsAt,
    demand,
    reasons,
  };
}

function classifyRateLimitWindows(snapshot: CodexRateLimitSnapshot): {
  fiveHour?: RateLimitWindow;
  weekly?: RateLimitWindow;
} {
  const result: { fiveHour?: RateLimitWindow; weekly?: RateLimitWindow } = {};
  const entries = [snapshot.primary, snapshot.secondary].filter(
    (window): window is RateLimitWindow => Boolean(window) && Number.isFinite(window?.usedPercent),
  );

  for (const window of entries) {
    if (window.windowDurationMins === 300) result.fiveHour = window;
    if (window.windowDurationMins === 10_080) result.weekly = window;
  }

  if (!result.fiveHour && snapshot.primary && snapshot.primary.windowDurationMins == null) {
    result.fiveHour = snapshot.primary;
  }
  if (!result.weekly && snapshot.secondary && snapshot.secondary.windowDurationMins == null) {
    result.weekly = snapshot.secondary;
  }
  if (!result.fiveHour && !result.weekly && entries.length === 1) {
    result.weekly = entries[0];
  }

  return result;
}

export async function checkCodexQuota(input: {
  taskContent: string;
  model?: string;
  thinking?: string;
  command?: string;
}): Promise<CodexQuotaAssessment> {
  const demand = estimateCodexTaskDemand(input);
  try {
    const recovered = await withAutomaticRecovery(
      () => readCodexRateLimits({ command: input.command }),
      { maxRetries: 1, delayMs: 100 },
    );
    const assessment = assessCodexQuota({ ...input, snapshot: recovered.value });
    if (recovered.recoveries.length > 0) {
      assessment.reasons.push(
        `Live quota read recovered after ${recovered.recoveries.length} transient failure(s).`,
      );
    }
    return assessment;
  } catch (error) {
    return {
      verdict: "UNAVAILABLE",
      source: "unavailable",
      model: input.model,
      thinking: input.thinking,
      demand,
      reasons: ["Live Codex quota could not be read."],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function formatCodexQuotaAssessment(assessment: CodexQuotaAssessment): string {
  const lines = [
    `Quota preflight: ${assessment.verdict}`,
    `Model: ${assessment.model ?? "default"}`,
    `Thinking: ${assessment.thinking ?? "default"}`,
    `Task estimate: ${assessment.demand.size}, reserve ${assessment.demand.requiredPrimaryRemainingPercent}% five-hour / ${assessment.demand.requiredSecondaryRemainingPercent}% weekly`,
  ];
  if (assessment.primaryRemainingPercent !== undefined) {
    lines.push(`Five-hour remaining: ${assessment.primaryRemainingPercent}%${formatReset(assessment.primaryResetsAt)}`);
  }
  if (assessment.secondaryRemainingPercent !== undefined) {
    lines.push(`Weekly remaining: ${assessment.secondaryRemainingPercent}%${formatReset(assessment.secondaryResetsAt)}`);
  }
  lines.push("Reasons:", ...assessment.reasons.map((reason) => `- ${reason}`));
  if (assessment.error) lines.push(`Error: ${assessment.error}`);
  return lines.join("\n");
}

export function formatCodexWorkflowBudget(
  assessment: CodexWorkflowBudgetAssessment,
): string {
  const budget = assessment.budget;
  const lines = [
    `Workflow quota budget: ${assessment.verdict}`,
    `Implementation: ${budget.implementation.model ?? "default"} thinking=${budget.implementation.thinking ?? "default"}`,
    `Acceptance: ${budget.acceptance.model} thinking=${budget.acceptance.thinking} risk=${budget.acceptance.risk}`,
    `Full reserve: ${budget.totalRequiredPrimaryRemainingPercent}% five-hour / ${budget.totalRequiredSecondaryRemainingPercent}% weekly`,
    `Repair reserve: ${budget.repairReserve.primaryPercent}% five-hour / ${budget.repairReserve.secondaryPercent}% weekly`,
  ];
  if (assessment.primaryRemainingPercent !== undefined) {
    lines.push(`Five-hour remaining: ${assessment.primaryRemainingPercent}%${formatReset(assessment.primaryResetsAt)}`);
  }
  if (assessment.secondaryRemainingPercent !== undefined) {
    lines.push(`Weekly remaining: ${assessment.secondaryRemainingPercent}%${formatReset(assessment.secondaryResetsAt)}`);
  }
  lines.push("Reasons:", ...assessment.reasons.map((reason) => `- ${reason}`));
  if (assessment.error) lines.push(`Error: ${assessment.error}`);
  return lines.join("\n");
}

function acceptanceDemandText(taskContent: string): string {
  const paths = taskContent.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9_-]+/g) ?? [];
  return [
    "Independently inspect and verify the completed task.",
    ...Array.from(new Set(paths)).slice(0, 8),
  ].join("\n");
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatReset(epochSeconds: number | null | undefined): string {
  if (!epochSeconds) return "";
  return ` (resets ${new Date(epochSeconds * 1000).toISOString()})`;
}
