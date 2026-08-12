import type { ServerConfig } from "./config.js";

export type ToolCategory =
  | "workspace"
  | "direct"
  | "application"
  | "workflow"
  | "delegation";

export const TOOL_NAMES = {
  workspace: { listAllowedRoots: "list_allowed_roots", open: "open_workspace" },
  direct: {
    read: "read", write: "write", edit: "edit", grep: "grep", glob: "glob", ls: "ls", shell: "bash",
    applyPatch: "apply_patch", execCommand: "exec_command", writeStdin: "write_stdin", showChanges: "show_changes",
    downloadArtifact: "download_artifact",
  },
  application: {
    getSpeakingBrief: "get_speaking_brief",
    recordSpeakingSession: "record_speaking_session",
  },
  workflow: {
    runSkill: "run_skill", searchSkills: "search_skills", resolveSkill: "resolve_skill",
    getPlan: "get_plan", updatePlan: "update_plan", getGoal: "get_goal", createGoal: "create_goal",
    updateGoal: "update_goal", writeReport: "write_workflow_report", createAcceptance: "create_acceptance_report",
    commitAccepted: "commit_accepted_task", createCodexTask: "create_codex_task",
    prepareWork: "prepare_work", finishTask: "finish_task",
    listProductLines: "list_product_lines", createProductLine: "create_product_line", openProductLine: "open_product_line",
    listGoals: "list_goals", createMilestone: "create_milestone", listMilestones: "list_milestones", activateMilestone: "activate_milestone",
    createTask: "create_task", listTasks: "list_tasks", updateTask: "update_task",
    startWorkSession: "start_work_session", resumeTask: "resume_task", showWorkSession: "show_work_session",
    showRunTimeline: "show_run_timeline", getRecoveryCapsule: "get_recovery_capsule",
    showDynamicWorkflow: "show_dynamic_workflow",
    checkpointSession: "checkpoint_session", handoffSession: "handoff_session", closeWorkSession: "close_work_session",
  },
  delegation: {
    checkQuota: "check_codex_quota", list: "list_subagents", run: "run_subagent_task", show: "show_subagent",
    resume: "resume_subagent", cancel: "cancel_subagent",
  },
} as const;

export interface ToolCatalogEntry {
  name: string;
  category: ToolCategory;
  enabled(config: Pick<ServerConfig, "toolMode" | "widgets" | "readOnlyLab" | "workflowToolMode" | "artifactsEnabled">): boolean;
}

const always = () => true;
const compactWorkflowTools = new Set<string>([
  TOOL_NAMES.workflow.prepareWork,
  TOOL_NAMES.workflow.finishTask,
  TOOL_NAMES.workflow.getRecoveryCapsule,
  TOOL_NAMES.workflow.runSkill,
  TOOL_NAMES.workflow.getPlan,
  TOOL_NAMES.workflow.getGoal,
  TOOL_NAMES.workflow.writeReport,
  TOOL_NAMES.workflow.createAcceptance,
  TOOL_NAMES.workflow.commitAccepted,
  TOOL_NAMES.workflow.createCodexTask,
]);
const compactDelegationTools = new Set<string>([
  TOOL_NAMES.delegation.checkQuota,
  TOOL_NAMES.delegation.run,
  TOOL_NAMES.delegation.show,
  TOOL_NAMES.delegation.resume,
  TOOL_NAMES.delegation.cancel,
]);
const entries: ToolCatalogEntry[] = [
  { name: TOOL_NAMES.workspace.listAllowedRoots, category: "workspace", enabled: always },
  { name: TOOL_NAMES.workspace.open, category: "workspace", enabled: always },
  { name: TOOL_NAMES.direct.read, category: "direct", enabled: always },
  { name: TOOL_NAMES.direct.edit, category: "direct", enabled: (config) => config.toolMode !== "codex" },
  { name: TOOL_NAMES.direct.write, category: "direct", enabled: (config) => config.toolMode !== "codex" },
  { name: TOOL_NAMES.direct.shell, category: "direct", enabled: (config) => config.toolMode !== "codex" },
  { name: TOOL_NAMES.direct.grep, category: "direct", enabled: (config) => config.toolMode === "full" },
  { name: TOOL_NAMES.direct.glob, category: "direct", enabled: (config) => config.toolMode === "full" },
  { name: TOOL_NAMES.direct.ls, category: "direct", enabled: (config) => config.toolMode === "full" },
  { name: TOOL_NAMES.direct.applyPatch, category: "direct", enabled: (config) => config.toolMode === "codex" },
  { name: TOOL_NAMES.direct.execCommand, category: "direct", enabled: (config) => config.toolMode === "codex" && !config.readOnlyLab },
  { name: TOOL_NAMES.direct.writeStdin, category: "direct", enabled: (config) => config.toolMode === "codex" && !config.readOnlyLab },
  { name: TOOL_NAMES.direct.showChanges, category: "direct", enabled: (config) => config.widgets === "changes" },
  { name: TOOL_NAMES.direct.downloadArtifact, category: "direct", enabled: (config) => config.artifactsEnabled },
  ...Object.values(TOOL_NAMES.application).map((name) => ({
    name,
    category: "application" as const,
    enabled: always,
  })),
  ...Object.values(TOOL_NAMES.workflow).map((name) => ({
    name,
    category: "workflow" as const,
    enabled: (config: Pick<ServerConfig, "workflowToolMode">) =>
      config.workflowToolMode === "advanced" || compactWorkflowTools.has(name),
  })),
  ...Object.values(TOOL_NAMES.delegation).map((name) => ({
    name,
    category: "delegation" as const,
    enabled: (config: Pick<ServerConfig, "workflowToolMode">) =>
      config.workflowToolMode === "advanced" || compactDelegationTools.has(name),
  })),
];

export const TOOL_CATALOG: readonly ToolCatalogEntry[] = entries;

export function catalogToolNames(category: ToolCategory): string[] {
  return entries.filter((entry) => entry.category === category).map((entry) => entry.name);
}

export function enabledToolNames(
  config: Pick<ServerConfig, "toolMode" | "widgets" | "readOnlyLab" | "workflowToolMode" | "artifactsEnabled">,
  category?: ToolCategory,
): string[] {
  return entries
    .filter((entry) => (!category || entry.category === category) && entry.enabled(config))
    .map((entry) => entry.name);
}

export function assertToolCatalogValid(): void {
  const names = entries.map((entry) => entry.name);
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
  if (duplicates.length > 0) throw new Error(`Duplicate tool catalog entries: ${Array.from(new Set(duplicates)).join(", ")}`);
}
