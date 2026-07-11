import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { isPathInsideRoot } from "./roots.js";
import { formatPathForPrompt } from "./skills.js";

export type WorkflowReportType =
  | "grill"
  | "diagnose"
  | "plan"
  | "goal"
  | "codex-task"
  | "acceptance"
  | "handoff";
export type PlanStepStatus = "pending" | "in_progress" | "blocked" | "completed" | "skipped";
export type GoalStatus = "active" | "blocked" | "completed" | "archived";

export interface SearchableSkill {
  name: string;
  description: string;
  source: "system" | "project" | "global" | "other";
  path: string;
  filePath?: string;
  instructions?: string;
}

export interface WorkflowPlanStep {
  step: string;
  status: PlanStepStatus;
  note?: string;
}

export interface WorkflowPlan {
  title: string;
  summary?: string;
  scopeIn: string[];
  scopeOut: string[];
  validation: string[];
  risks: string[];
  status: "draft" | "active" | "completed" | "archived";
  revision: number;
  steps: WorkflowPlanStep[];
  updatedAt: string;
}

export interface WorkflowGoal {
  objective: string;
  scopeIn: string[];
  scopeOut: string[];
  successCriteria: string[];
  verification: string[];
  stopConditions: string[];
  currentSummary?: string;
  status: GoalStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CodexRouting {
  model: "GPT-5.4 mini" | "GPT-5.4" | "GPT-5.5" | "GPT-5.6 Luna" | "GPT-5.6 Terra" | "GPT-5.6 Sol";
  effort: "Low" | "Medium" | "High" | "Ultra";
  prefix:
    | "gpt54mini-low"
    | "gpt54-medium"
    | "gpt54-high"
    | "gpt55-high"
    | "gpt55-ultra"
    | "gpt56luna-low"
    | "gpt56terra-medium"
    | "gpt56terra-high"
    | "gpt56sol-high"
    | "gpt56sol-ultra";
  why: string[];
  escalateTo?: string;
}

export interface CodexTaskSourceSelection {
  needsSourceSelection: true;
  candidates: string[];
  message: string;
}

export interface CodexTaskCreated {
  needsSourceSelection: false;
  path: string;
  relativePath: string;
  routing: CodexRouting;
  sourcePath?: string;
}

export type AcceptanceVerdict = "PASS" | "FAIL" | "NEEDS_FIX";

export interface AcceptanceReportCreated {
  needsSourceSelection: false;
  path: string;
  relativePath: string;
  sourcePath?: string;
  verdict: AcceptanceVerdict;
}

const SYSTEM_SKILLS: SearchableSkill[] = [
  {
    name: "plan",
    description: "Create, resume, and maintain a durable implementation plan before code changes.",
    source: "system",
    path: "skill://devspace/system/plan",
    instructions: [
      "# DevSpace Plan",
      "",
      "Use for /plan or explicit implementation planning.",
      "Call get_plan first. Inspect read-only. Persist the complete plan with update_plan.",
      "Do not modify project files while planning.",
      "End user-facing planning reports with ## Codex Task when implementation work is produced.",
    ].join("\n"),
  },
  {
    name: "goal",
    description: "Define and maintain a durable, verifiable project goal across sessions.",
    source: "system",
    path: "skill://devspace/system/goal",
    instructions: [
      "# DevSpace Goal",
      "",
      "Use for /goal or explicit durable cross-session objectives.",
      "Call get_goal first. Do not silently replace an active goal.",
      "Track objective, scope, success criteria, verification, stop conditions, status, and summary.",
    ].join("\n"),
  },
  {
    name: "codex-task",
    description: "Generate a Codex-ready task with Codex Routing and copy prompt.",
    source: "system",
    path: "skill://devspace/system/codex-task",
    instructions: [
      "# Codex Task",
      "",
      "Use for /codex-task. Select a source workflow report or ask the user when ambiguous.",
      "Allowed sources include grill, diagnose, plan, and acceptance reports.",
      "Every generated task must include Copy Prompt For Codex, Codex Routing, Scope, Verification, Rollback, and Risks.",
      "Codex Routing is advisory for the human operator; Codex will not auto-switch models from the file.",
    ].join("\n"),
  },
  {
    name: "acceptance",
    description: "Verify a completed Codex task against its source task, evidence, scope, and verification requirements.",
    source: "system",
    path: "skill://devspace/system/acceptance",
    instructions: [
      "# DevSpace Acceptance",
      "",
      "Use for /acceptance or explicit Codex result验收.",
      "Read the source codex-task first. Inspect git status, changed files, focused tests, and artifacts needed by the task.",
      "Do not modify project files during acceptance except writing an acceptance report.",
      "Verdict must be PASS, FAIL, or NEEDS_FIX.",
      "Write the report with create_acceptance_report under reports/devspace-workflow/acceptance/ and include exact acceptedFiles.",
      "For PASS, preview commit_accepted_task and ask for explicit user confirmation before committing. Never push automatically.",
    ].join("\n"),
  },
];

export function searchWorkflowSkills(input: {
  workspaceRoot: string;
  skills: Skill[];
  query?: string;
  limit?: number;
}): SearchableSkill[] {
  const query = input.query?.trim().toLowerCase();
  const skills = dedupeSkills(input.workspaceRoot, input.skills);
  const all = [...SYSTEM_SKILLS, ...skills];
  const filtered = query
    ? all.filter((skill) =>
        [skill.name, skill.description, skill.path].some((value) => value.toLowerCase().includes(query)),
      )
    : all;
  return filtered.slice(0, input.limit ?? 24);
}

export function resolveWorkflowSkill(input: {
  workspaceRoot: string;
  skills: Skill[];
  nameOrAlias: string;
}): SearchableSkill | undefined {
  const name = normalizeSkillName(input.nameOrAlias);
  return searchWorkflowSkills({
    workspaceRoot: input.workspaceRoot,
    skills: input.skills,
    limit: 200,
  }).find((skill) => normalizeSkillName(skill.name) === name);
}

export function skillInstructions(skill: SearchableSkill): string {
  if (skill.instructions !== undefined) return skill.instructions;
  if (!skill.filePath) throw new Error(`Skill ${skill.name} has no readable file path.`);
  return readFileSync(skill.filePath, "utf8");
}

export async function getWorkflowPlan(stateDir: string, workspaceRoot: string): Promise<WorkflowPlan | undefined> {
  const state = await readWorkflowState(stateDir, workspaceRoot);
  return state.plan;
}

export async function updateWorkflowPlan(
  stateDir: string,
  workspaceRoot: string,
  input: Omit<WorkflowPlan, "revision" | "updatedAt"> & { expectedRevision: number },
): Promise<WorkflowPlan> {
  validatePlanSteps(input.steps);
  const state = await readWorkflowState(stateDir, workspaceRoot);
  const currentRevision = state.plan?.revision ?? 0;
  if (input.expectedRevision !== currentRevision) {
    throw new Error(`Plan revision conflict: current revision is ${currentRevision}. Reload get_plan before updating.`);
  }

  const plan: WorkflowPlan = {
    title: input.title,
    summary: input.summary,
    scopeIn: input.scopeIn,
    scopeOut: input.scopeOut,
    validation: input.validation,
    risks: input.risks,
    status: input.status,
    steps: input.steps,
    revision: currentRevision + 1,
    updatedAt: new Date().toISOString(),
  };
  state.plan = plan;
  await writeWorkflowState(stateDir, workspaceRoot, state);
  return plan;
}

export async function getWorkflowGoal(stateDir: string, workspaceRoot: string): Promise<WorkflowGoal | undefined> {
  const state = await readWorkflowState(stateDir, workspaceRoot);
  return state.goal;
}

export async function createWorkflowGoal(
  stateDir: string,
  workspaceRoot: string,
  input: Omit<WorkflowGoal, "revision" | "createdAt" | "updatedAt" | "status"> & { status?: GoalStatus },
): Promise<WorkflowGoal> {
  const state = await readWorkflowState(stateDir, workspaceRoot);
  if (state.goal && state.goal.status === "active") {
    throw new Error("An active Goal already exists. Call get_goal and update or archive it before creating a new one.");
  }
  const now = new Date().toISOString();
  const goal: WorkflowGoal = {
    ...input,
    status: input.status ?? "active",
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  state.goal = goal;
  await writeWorkflowState(stateDir, workspaceRoot, state);
  return goal;
}

export async function updateWorkflowGoal(
  stateDir: string,
  workspaceRoot: string,
  input: Partial<Omit<WorkflowGoal, "revision" | "createdAt" | "updatedAt">> & { expectedRevision: number },
): Promise<WorkflowGoal> {
  const state = await readWorkflowState(stateDir, workspaceRoot);
  if (!state.goal) throw new Error("No current Goal. Call create_goal first.");
  if (input.expectedRevision !== state.goal.revision) {
    throw new Error(`Goal revision conflict: current revision is ${state.goal.revision}. Reload get_goal before updating.`);
  }
  const goal: WorkflowGoal = {
    ...state.goal,
    ...definedFields(input),
    revision: state.goal.revision + 1,
    updatedAt: new Date().toISOString(),
  };
  state.goal = goal;
  await writeWorkflowState(stateDir, workspaceRoot, state);
  return goal;
}

export async function writeWorkflowReport(input: {
  workspaceRoot: string;
  type: WorkflowReportType;
  topic: string;
  content: string;
}): Promise<{ path: string; relativePath: string }> {
  const dir = workflowReportDir(input.workspaceRoot, input.type);
  await mkdir(dir, { recursive: true });
  const file = `${slugify(input.topic)}_${dateStamp()}.md`;
  const path = resolve(dir, file);
  assertWorkflowWritable(input.workspaceRoot, path);
  await writeFile(path, input.content.endsWith("\n") ? input.content : `${input.content}\n`, "utf8");
  return { path, relativePath: relative(input.workspaceRoot, path) };
}

export async function createCodexTask(input: {
  workspaceRoot: string;
  source?: string;
  topic?: string;
  codexTaskMarkdown?: string;
}): Promise<CodexTaskCreated | CodexTaskSourceSelection> {
  const source = await selectCodexTaskSource(input.workspaceRoot, input.source);
  if (source.needsSourceSelection) return source;

  const sourceText = source.path ? await readFile(source.path, "utf8") : "";
  const topic = input.topic ?? defaultTaskTopic(sourceText, source.path);
  const baseTask = input.codexTaskMarkdown?.trim() || defaultCodexTask(topic, sourceText, source.path);
  const routing = routeCodexTask(`${topic}\n${sourceText}\n${input.codexTaskMarkdown ?? ""}`);
  const dir = workflowReportDir(input.workspaceRoot, "codex-task");
  await mkdir(dir, { recursive: true });
  const file = `${routing.prefix}_${slugify(topic)}_${dateStamp()}.md`;
  const path = resolve(dir, file);
  assertWorkflowWritable(input.workspaceRoot, path);
  const content = codexTaskDocument({
    workspaceRoot: input.workspaceRoot,
    path,
    routing,
    sourcePath: source.path,
    codexTaskMarkdown: baseTask,
  });
  await writeFile(path, content, "utf8");
  return {
    needsSourceSelection: false,
    path,
    relativePath: relative(input.workspaceRoot, path),
    routing,
    sourcePath: source.path,
  };
}

export async function createAcceptanceReport(input: {
  workspaceRoot: string;
  source?: string;
  verdict: AcceptanceVerdict;
  summary: string;
  acceptedFiles?: string[];
  checks?: string[];
  issues?: string[];
  evidence?: string[];
  nextSteps?: string[];
  content?: string;
}): Promise<AcceptanceReportCreated | CodexTaskSourceSelection> {
  const source = await selectAcceptanceSource(input.workspaceRoot, input.source);
  if (source.needsSourceSelection) return source;

  const sourceText = source.path ? await readFile(source.path, "utf8") : "";
  const sourceName = source.path ? basename(source.path).replace(/\.md$/, "") : "codex_task";
  const dir = workflowReportDir(input.workspaceRoot, "acceptance");
  await mkdir(dir, { recursive: true });
  const file = `${input.verdict.toLowerCase()}_${slugify(sourceName)}_${dateStamp()}.md`;
  const path = resolve(dir, file);
  assertWorkflowWritable(input.workspaceRoot, path);
  const content = input.content?.trim()
    ? ensureAcceptedFilesSection(input.content.trim(), input.acceptedFiles ?? [])
    : acceptanceReportDocument({
        workspaceRoot: input.workspaceRoot,
        sourcePath: source.path,
        sourceText,
        verdict: input.verdict,
        summary: input.summary,
        acceptedFiles: input.acceptedFiles ?? [],
        checks: input.checks ?? [],
        issues: input.issues ?? [],
        evidence: input.evidence ?? [],
        nextSteps: input.nextSteps ?? [],
      });
  await writeFile(path, content.endsWith("\n") ? content : `${content}\n`, "utf8");
  return {
    needsSourceSelection: false,
    path,
    relativePath: relative(input.workspaceRoot, path),
    sourcePath: source.path,
    verdict: input.verdict,
  };
}

export function formatPlan(plan: WorkflowPlan | undefined): string {
  if (!plan) return "No current Plan for this workspace.";
  return [
    `Plan: ${plan.title}`,
    `Status: ${plan.status}`,
    `Revision: ${plan.revision}`,
    plan.summary ? `Summary: ${plan.summary}` : undefined,
    "",
    "Steps:",
    ...plan.steps.map((step, index) => `${index + 1}. [${step.status}] ${step.step}${step.note ? ` — ${step.note}` : ""}`),
  ].filter((line): line is string => line !== undefined).join("\n");
}

export function formatGoal(goal: WorkflowGoal | undefined): string {
  if (!goal) return "No current Goal for this workspace.";
  return [
    `Goal: ${goal.objective}`,
    `Status: ${goal.status}`,
    `Revision: ${goal.revision}`,
    goal.currentSummary ? `Summary: ${goal.currentSummary}` : undefined,
    "",
    "Success criteria:",
    ...goal.successCriteria.map((item) => `- ${item}`),
    "",
    "Verification:",
    ...goal.verification.map((item) => `- ${item}`),
  ].filter((line): line is string => line !== undefined).join("\n");
}

function dedupeSkills(workspaceRoot: string, skills: Skill[]): SearchableSkill[] {
  const byName = new Map<string, SearchableSkill>();
  for (const skill of skills) {
    const item: SearchableSkill = {
      name: skill.name,
      description: skill.description,
      source: classifySkillSource(workspaceRoot, skill.filePath),
      path: formatPathForPrompt(skill.filePath),
      filePath: skill.filePath,
    };
    const key = normalizeSkillName(skill.name);
    const previous = byName.get(key);
    if (!previous || skillPriority(item.source) < skillPriority(previous.source)) {
      byName.set(key, item);
    }
  }
  return Array.from(byName.values()).sort((a, b) => skillPriority(a.source) - skillPriority(b.source) || a.name.localeCompare(b.name));
}

function normalizeSkillName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

function classifySkillSource(workspaceRoot: string, filePath: string): SearchableSkill["source"] {
  const projectSkills = resolve(workspaceRoot, ".agents", "skills");
  const globalSkills = resolve(homedir(), ".codex", "skills");
  if (isPathInsideRoot(filePath, projectSkills)) return "project";
  if (isPathInsideRoot(filePath, globalSkills)) return "global";
  return "other";
}

function skillPriority(source: SearchableSkill["source"]): number {
  return source === "system" ? 0 : source === "project" ? 1 : source === "global" ? 2 : 3;
}

interface WorkflowState {
  plan?: WorkflowPlan;
  goal?: WorkflowGoal;
}

async function readWorkflowState(stateDir: string, workspaceRoot: string): Promise<WorkflowState> {
  const path = workflowStatePath(stateDir, workspaceRoot);
  if (!existsSync(path)) return {};
  return JSON.parse(await readFile(path, "utf8")) as WorkflowState;
}

async function writeWorkflowState(stateDir: string, workspaceRoot: string, state: WorkflowState): Promise<void> {
  const path = workflowStatePath(stateDir, workspaceRoot);
  await mkdir(resolve(path, ".."), { recursive: true });
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function workflowStatePath(stateDir: string, workspaceRoot: string): string {
  const key = createHash("sha256").update(resolve(workspaceRoot)).digest("hex").slice(0, 24);
  return resolve(stateDir, "workflow-core", `${key}.json`);
}

function definedFields<T extends Record<string, unknown>>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Partial<T>;
}

function validatePlanSteps(steps: WorkflowPlanStep[]): void {
  const inProgress = steps.filter((step) => step.status === "in_progress").length;
  if (inProgress > 1) throw new Error("At most one plan step may be in_progress.");
}

function workflowReportDir(workspaceRoot: string, type: WorkflowReportType): string {
  return resolve(workspaceRoot, "reports", "devspace-workflow", type);
}

function assertWorkflowWritable(workspaceRoot: string, path: string): void {
  const reportsRoot = resolve(workspaceRoot, "reports", "devspace-workflow");
  const configRoot = resolve(workspaceRoot, ".devspace-workflow");
  if (isPathInsideRoot(path, reportsRoot) || isPathInsideRoot(path, configRoot)) return;
  throw new Error(`Workflow write path is outside approved locations: ${path}`);
}

function slugify(input: string): string {
  const slug = input
    .normalize("NFKD")
    .replace(/[^\p{Letter}\p{Number}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase()
    .slice(0, 80);
  return slug || "workflow";
}

function dateStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

async function selectCodexTaskSource(
  workspaceRoot: string,
  source?: string,
): Promise<{ needsSourceSelection: false; path?: string } | CodexTaskSourceSelection> {
  const candidates = await codexTaskSourceCandidates(workspaceRoot);
  if (source) {
    const normalized = source.replace(/^reports\/devspace-workflow\//, "");
    const slug = slugify(normalized);
    const matches = candidates.filter((candidate) =>
      candidate.includes(normalized) ||
      candidate.includes(slug) ||
      basename(candidate).includes(normalized) ||
      basename(candidate).includes(slug) ||
      candidate.includes(source),
    );
    if (matches.length === 1) return { needsSourceSelection: false, path: resolve(workspaceRoot, "reports", "devspace-workflow", matches[0]) };
    if (matches.length > 1) {
      return {
        needsSourceSelection: true,
        candidates: matches,
        message: "Multiple workflow reports match the requested source. Ask the user to choose one.",
      };
    }
    throw new Error(`No workflow report matches source: ${source}`);
  }

  if (candidates.length === 0) {
    return {
      needsSourceSelection: true,
      candidates: [],
      message: "No grill/diagnose/plan workflow reports exist. Run /grill, /diagnose, or /plan first.",
    };
  }
  if (candidates.length === 1) {
    return { needsSourceSelection: false, path: resolve(workspaceRoot, "reports", "devspace-workflow", candidates[0]) };
  }
  return {
    needsSourceSelection: true,
    candidates,
    message: "Multiple workflow reports are available. Ask the user which source should be used for /codex-task.",
  };
}

async function selectAcceptanceSource(
  workspaceRoot: string,
  source?: string,
): Promise<{ needsSourceSelection: false; path?: string } | CodexTaskSourceSelection> {
  const candidates = await reportCandidates(workspaceRoot, ["codex-task"]);
  if (source) return matchReportCandidate(workspaceRoot, candidates, source, "codex-task");
  if (candidates.length === 0) {
    return {
      needsSourceSelection: true,
      candidates: [],
      message: "No codex-task workflow reports exist. Generate a Codex Task before running /acceptance.",
    };
  }
  if (candidates.length === 1) {
    return { needsSourceSelection: false, path: resolve(workspaceRoot, "reports", "devspace-workflow", candidates[0]) };
  }
  return {
    needsSourceSelection: true,
    candidates,
    message: "Multiple codex-task reports are available. Ask the user which completed task should be accepted.",
  };
}

async function codexTaskSourceCandidates(workspaceRoot: string): Promise<string[]> {
  return reportCandidates(workspaceRoot, ["grill", "diagnose", "plan", "acceptance"]);
}

async function reportCandidates(workspaceRoot: string, types: WorkflowReportType[]): Promise<string[]> {
  const result: string[] = [];
  for (const type of types) {
    const dir = workflowReportDir(workspaceRoot, type);
    if (!existsSync(dir)) continue;
    const files = await readdir(dir);
    for (const file of files.filter((item) => item.endsWith(".md")).sort()) {
      result.push(`${type}/${file}`);
    }
  }
  return result;
}

function matchReportCandidate(
  workspaceRoot: string,
  candidates: string[],
  source: string,
  kind: string,
): { needsSourceSelection: false; path?: string } | CodexTaskSourceSelection {
  const normalized = source.replace(/^reports\/devspace-workflow\//, "");
  const slug = slugify(normalized);
  const matches = candidates.filter((candidate) =>
    candidate.includes(normalized) ||
    candidate.includes(slug) ||
    basename(candidate).includes(normalized) ||
    basename(candidate).includes(slug) ||
    candidate.includes(source),
  );
  if (matches.length === 1) {
    return { needsSourceSelection: false, path: resolve(workspaceRoot, "reports", "devspace-workflow", matches[0]) };
  }
  if (matches.length > 1) {
    return {
      needsSourceSelection: true,
      candidates: matches,
      message: `Multiple ${kind} workflow reports match the requested source. Ask the user to choose one.`,
    };
  }
  throw new Error(`No ${kind} workflow report matches source: ${source}`);
}

function routeCodexTask(text: string): CodexRouting {
  const haystack = text.toLowerCase();
  if (/(architecture|redesign|ledger|risk kernel|workflow engine|devspace|play a god|架构|重构|账本|工作流核心)/i.test(haystack)) {
    return {
      model: "GPT-5.6 Sol",
      effort: "Ultra",
      prefix: "gpt56sol-ultra",
      why: ["Architecture or workflow-core level decision."],
      escalateTo: "Keep GPT-5.6 Sol Ultra; split into smaller tasks before implementation if unclear.",
    };
  }
  if (/(trading|risk|account|cron|runtime|telegram|delivery|风控|账户|交易|持仓|作战卡|推送|定时)/i.test(haystack)) {
    return {
      model: "GPT-5.6 Sol",
      effort: "High",
      prefix: "gpt56sol-high",
      why: ["Touches trading/risk/account/cron/runtime/Telegram-sensitive behavior."],
      escalateTo: "GPT-5.6 Sol Ultra if the task becomes architectural or ambiguous.",
    };
  }
  if (/(multi-file|multiple files|多文件|cross-module|跨模块)/i.test(haystack)) {
    return {
      model: "GPT-5.6 Terra",
      effort: "High",
      prefix: "gpt56terra-high",
      why: ["Bounded multi-file change with verification."],
      escalateTo: "GPT-5.6 Sol High if trading/risk/runtime behavior appears.",
    };
  }
  if (/(doc-only|documentation|markdown|format|summary|文档|报告|格式|摘要)/i.test(haystack)) {
    return {
      model: "GPT-5.6 Luna",
      effort: "Low",
      prefix: "gpt56luna-low",
      why: ["Documentation or formatting oriented work."],
      escalateTo: "GPT-5.6 Terra Medium if code or tests are needed.",
    };
  }
  return {
    model: "GPT-5.6 Terra",
    effort: "Medium",
    prefix: "gpt56terra-medium",
    why: ["Scoped implementation task with clear verification."],
    escalateTo: "GPT-5.6 Terra High for bounded multi-file changes; GPT-5.6 Sol High for trading/risk/runtime.",
  };
}

function defaultCodexTask(topic: string, sourceText: string, sourcePath?: string): string {
  return [
    "## Codex Task",
    "",
    "### User-visible Result",
    topic,
    "",
    "### Deliverables",
    "- Produce the smallest complete implementation that achieves the user-visible result.",
    "- Report the changed files and the evidence used to verify the result.",
    "",
    "### Context",
    sourcePath ? `Derived from workflow report: ${sourcePath}` : "No explicit source report was provided.",
    sourcePath ? "Read the complete source report before editing; the excerpt below is only a preview." : "",
    sourceText ? "#### Source Report Preview" : "",
    sourceText ? "```markdown" : "",
    sourceText ? sourceText.slice(0, 4000) : "",
    sourceText ? "```" : "",
    "",
    "### Scope",
    "Allowed:",
    "- Inspect directly relevant files.",
    "- Make only the smallest necessary implementation changes.",
    "",
    "Forbidden:",
    "- Do not touch secrets, databases, logs, sessions, or unrelated runtime state.",
    "",
    "### Relevant Files",
    "Likely:",
    "- To be determined by Codex after reading the source report.",
    "",
    "### Steps",
    "1. Read the source report and relevant instructions.",
    "2. Inspect the smallest relevant code surface.",
    "3. Implement the scoped change.",
    "4. Run focused verification.",
    "",
    "### Acceptance Criteria",
    "- The user-visible result and required deliverables are complete.",
    "- Changes stay within Scope and preserve every Forbidden boundary.",
    "- Missing or unverifiable information is reported instead of guessed.",
    "",
    "### Verification",
    "- Run the focused commands named in the source report, or explain why they are unavailable.",
    "",
    "### Final Check",
    "- Check every acceptance criterion against concrete evidence before declaring success.",
    "- Confirm the implementation, tests, generated artifacts, and final report agree.",
    "- Separate verified facts from inferences and list anything that remains unverified.",
    "",
    "### Rollback",
    "- Revert only the files changed for this task.",
    "",
    "### Risks",
    "- Source report may require refinement before implementation.",
  ].join("\n");
}

function defaultTaskTopic(sourceText: string, sourcePath?: string): string {
  const lines = sourceText.split(/\r?\n/);
  const outcomeHeading = /^#{2,4}\s+(user-visible result|goal|objective|task outcome)\s*$/i;
  const headingIndex = lines.findIndex((line) => outcomeHeading.test(line.trim()));
  if (headingIndex >= 0) {
    const outcome = lines.slice(headingIndex + 1).find((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith("#");
    });
    if (outcome) return outcome.trim().replace(/^[-*]\s+/, "").slice(0, 240);
  }

  const firstProse = lines.find((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0
      && !trimmed.startsWith("#")
      && !trimmed.startsWith("```")
      && trimmed !== "---"
      && !/^[A-Za-z0-9_-]+:\s/.test(trimmed);
  });
  if (firstProse) return firstProse.trim().replace(/^[-*]\s+/, "").slice(0, 240);

  return sourcePath ? basename(sourcePath).replace(/\.md$/, "") : "codex_task";
}

function codexTaskDocument(input: {
  workspaceRoot: string;
  path: string;
  routing: CodexRouting;
  sourcePath?: string;
  codexTaskMarkdown: string;
}): string {
  return [
    "---",
    `recommended_model: ${input.routing.model}`,
    `recommended_effort: ${input.routing.effort}`,
    `routing_prefix: ${input.routing.prefix}`,
    input.sourcePath ? `source: ${relative(input.workspaceRoot, input.sourcePath)}` : "source: none",
    "---",
    "",
    "## Copy Prompt For Codex",
    "",
    "请在 Codex 中选择：",
    `- Model: ${input.routing.model}`,
    `- Effort: ${input.routing.effort}`,
    "",
    "然后读取并执行这个任务文件：",
    "",
    input.path,
    "",
    "执行时严格遵守：",
    "- User-visible Result",
    "- Deliverables",
    "- Scope",
    "- Forbidden",
    "- Acceptance Criteria",
    "- Verification",
    "- Final Check",
    "- Rollback",
    "",
    "## Codex Routing",
    "",
    "Use in Codex:",
    `- Model: ${input.routing.model}`,
    `- Effort: ${input.routing.effort}`,
    "- Executor: Codex local",
    "",
    "Why:",
    ...input.routing.why.map((reason) => `- ${reason}`),
    "",
    input.routing.escalateTo ? `Escalate to: ${input.routing.escalateTo}` : undefined,
    "",
    input.codexTaskMarkdown,
    "",
  ].filter((line): line is string => line !== undefined).join("\n");
}

function acceptanceReportDocument(input: {
  workspaceRoot: string;
  sourcePath?: string;
  sourceText: string;
  verdict: AcceptanceVerdict;
  summary: string;
  acceptedFiles: string[];
  checks: string[];
  issues: string[];
  evidence: string[];
  nextSteps: string[];
}): string {
  return [
    "# Codex Task Acceptance Report",
    "",
    `Verdict: ${input.verdict}`,
    `Source: ${input.sourcePath ? relative(input.workspaceRoot, input.sourcePath) : "none"}`,
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Summary",
    "",
    input.summary,
    "",
    "## Accepted Files",
    "",
    ...(input.acceptedFiles.length > 0 ? input.acceptedFiles.map((file) => `- \`${file}\``) : ["- None."]),
    "",
    "## Checks",
    "",
    ...(input.checks.length > 0 ? input.checks.map((check) => `- ${check}`) : ["- No checks recorded."]),
    "",
    "## Evidence",
    "",
    ...(input.evidence.length > 0 ? input.evidence.map((item) => `- ${item}`) : ["- No evidence recorded."]),
    "",
    "## Issues",
    "",
    ...(input.issues.length > 0 ? input.issues.map((issue) => `- ${issue}`) : ["- None."]),
    "",
    "## Next Steps",
    "",
    ...(input.nextSteps.length > 0 ? input.nextSteps.map((step) => `- ${step}`) : ["- None."]),
    "",
    "## Source Task Excerpt",
    "",
    "```markdown",
    input.sourceText.slice(0, 4000),
    "```",
    "",
  ].join("\n");
}

function ensureAcceptedFilesSection(content: string, acceptedFiles: string[]): string {
  if (/^## Accepted Files\s*$/im.test(content) || acceptedFiles.length === 0) return content;
  return [
    content,
    "",
    "## Accepted Files",
    "",
    ...acceptedFiles.map((file) => `- \`${file}\``),
  ].join("\n");
}
