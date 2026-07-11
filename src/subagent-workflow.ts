import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import { isPathInsideRoot } from "./roots.js";

export interface ResolvedSubagentTask {
  path: string;
  relativePath: string;
  content: string;
  routing: SubagentTaskRouting;
}

export interface SubagentTaskRouting {
  recommendedModel?: string;
  recommendedEffort?: string;
  model?: string;
  thinking?: string;
}

export async function resolveSubagentTask(input: {
  workspaceRoot: string;
  task?: string;
}): Promise<ResolvedSubagentTask> {
  const path = input.task?.trim() && input.task.trim() !== "latest"
    ? resolveRequestedCodexTask(input.workspaceRoot, input.task.trim())
    : await latestCodexTask(input.workspaceRoot);
  const content = await readFile(path, "utf8");
  return {
    path,
    relativePath: relative(input.workspaceRoot, path),
    content,
    routing: parseSubagentTaskRouting(content),
  };
}

export function parseSubagentTaskRouting(content: string): SubagentTaskRouting {
  const frontmatter = readFrontmatter(content);
  const recommendedModel = frontmatter.get("recommended_model") ?? readListField(content, "Model");
  const recommendedEffort = frontmatter.get("recommended_effort") ?? readListField(content, "Effort");
  const model = modelIdFromRecommendedModel(recommendedModel);
  return {
    recommendedModel,
    recommendedEffort,
    model,
    thinking: thinkingFromRecommendedEffort(recommendedEffort, model),
  };
}

export function buildSubagentTaskPrompt(input: {
  taskRelativePath: string;
  extraPrompt?: string;
}): string {
  return [
    `Read and execute this Codex task file: ${input.taskRelativePath}`,
    "",
    "Rules:",
    "- Read applicable AGENTS.md files before editing.",
    "- If the task frontmatter names a source workflow report, read that complete report before editing.",
    "- Follow the task User-visible Result, Deliverables, Scope, Forbidden, Acceptance Criteria, Verification, Final Check, Rollback, and Risks exactly.",
    "- Keep edits minimal and preserve unrelated user/runtime changes.",
    "- Run the task's focused verification commands when available.",
    "- Before finishing, check every acceptance criterion and Final Check item against concrete evidence; report anything unverified instead of guessing.",
    "- End with user_visible_result, deliverables, changed_files, tests_run, final_check, blockers, and notes.",
    input.extraPrompt?.trim() ? "" : undefined,
    input.extraPrompt?.trim() ? `Additional user instruction: ${input.extraPrompt.trim()}` : undefined,
  ].filter((line): line is string => line !== undefined).join("\n");
}

function resolveRequestedCodexTask(workspaceRoot: string, task: string): string {
  const reportsRoot = resolve(workspaceRoot, "reports", "devspace-workflow", "codex-task");
  const candidate = task.startsWith("reports/")
    ? resolve(workspaceRoot, task)
    : resolve(reportsRoot, task);
  assertCodexTaskPath(workspaceRoot, candidate);
  if (!existsSync(candidate)) throw new Error(`Codex task not found: ${task}`);
  return candidate;
}

async function latestCodexTask(workspaceRoot: string): Promise<string> {
  const dir = resolve(workspaceRoot, "reports", "devspace-workflow", "codex-task");
  if (!existsSync(dir)) {
    throw new Error("No codex-task directory exists. Create a codex-task first.");
  }

  const entries = await readdir(dir, { withFileTypes: true });
  const candidates = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map(async (entry) => {
      const path = resolve(dir, entry.name);
      return { path, mtimeMs: (await stat(path)).mtimeMs };
    }));
  const latest = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || basename(b.path).localeCompare(basename(a.path)))[0];
  if (!latest) throw new Error("No codex-task markdown files exist. Create a codex-task first.");
  assertCodexTaskPath(workspaceRoot, latest.path);
  return latest.path;
}

function assertCodexTaskPath(workspaceRoot: string, path: string): void {
  const reportsRoot = resolve(workspaceRoot, "reports", "devspace-workflow", "codex-task");
  if (!isPathInsideRoot(path, reportsRoot)) {
    throw new Error(`Subagent task must be under reports/devspace-workflow/codex-task/: ${path}`);
  }
}

function readFrontmatter(content: string): Map<string, string> {
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return new Map();
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (end === -1) return new Map();

  const result = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    result.set(match[1]!, match[2]!.trim().replace(/^["']|["']$/g, ""));
  }
  return result;
}

function readListField(content: string, field: "Model" | "Effort"): string | undefined {
  const match = new RegExp(`-\\s*${field}:\\s*([^\\n]+)`, "i").exec(content);
  return match?.[1]?.trim();
}

function modelIdFromRecommendedModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const normalized = model.trim().toLowerCase().replace(/[_\s]+/g, "-").replace(/^gpt-?/, "gpt-");
  if (normalized.includes("5.6") && normalized.includes("sol")) return "gpt-5.6-sol";
  if (normalized.includes("5.6") && normalized.includes("terra")) return "gpt-5.6-terra";
  if (normalized.includes("5.6") && normalized.includes("luna")) return "gpt-5.6-luna";
  if (normalized.includes("5.6")) return "gpt-5.6-terra";
  if (normalized.includes("5.5")) return "gpt-5.5";
  if (normalized.includes("5.4") && normalized.includes("mini")) return "gpt-5.4-mini";
  if (normalized.includes("5.4")) return "gpt-5.4";
  return model.trim();
}

function thinkingFromRecommendedEffort(effort: string | undefined, model: string | undefined): string | undefined {
  if (!effort) return undefined;
  const normalized = effort.trim().toLowerCase();
  if (["low", "medium", "high", "xhigh"].includes(normalized)) return normalized;
  if (normalized === "max") return model?.startsWith("gpt-5.6-") ? "max" : "xhigh";
  if (normalized === "ultra" || normalized === "超高") {
    if (model === "gpt-5.6-sol" || model === "gpt-5.6-terra") return "ultra";
    if (model === "gpt-5.6-luna") return "max";
    return "xhigh";
  }
  if (normalized === "中" || normalized === "中等") return "medium";
  if (normalized === "低") return "low";
  if (normalized === "高") return "high";
  return effort.trim();
}
