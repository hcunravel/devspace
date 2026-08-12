import type { ServerConfig } from "./config.js";
import { catalogToolNames, enabledToolNames } from "./tool-catalog.js";

export const WORKFLOW_TOOL_NAMES = catalogToolNames("workflow");
export const DELEGATION_TOOL_NAMES = catalogToolNames("delegation");

export const EXECUTION_MODES = [
  {
    name: "Audit",
    access: "read-only",
    summary: "Investigate and verify with workspace evidence without modifying files.",
  },
  {
    name: "Design",
    access: "read-only",
    summary: "Produce exact scope, verification, rollback, and risks without modifying files.",
  },
  {
    name: "Direct Implementation",
    access: "direct-tools",
    summary: "Use this ChatGPT session's edit/write tools for an explicitly approved, small, bounded change.",
  },
  {
    name: "Delegated Implementation",
    access: "subagent",
    summary: "Use a configured coding subagent only after the user explicitly requests or approves delegation.",
  },
] as const;

export interface UnifiedWorkspaceCapabilities {
  primaryEntryPoint: "devspace-lab";
  directTools: string[];
  applicationTools: string[];
  workflowTools: string[];
  executionModes: Array<{
    name: string;
    access: string;
    summary: string;
  }>;
  delegation: {
    tools: string[];
    providersEnabled: boolean;
    explicitOnly: false;
    automatic: true;
  };
  safetyBoundaries: string[];
}

export function directWorkspaceToolsEnabled(config: Pick<ServerConfig, "toolMode">): boolean {
  return config.toolMode !== "codex";
}

export function unifiedWorkspaceCapabilities(
  config: Pick<ServerConfig, "toolMode" | "subagents" | "widgets" | "readOnlyLab" | "workflowToolMode" | "artifactsEnabled" | "autoCommitAccepted">,
): UnifiedWorkspaceCapabilities {
  return {
    primaryEntryPoint: "devspace-lab",
    directTools: enabledToolNames(config, "direct"),
    applicationTools: enabledToolNames(config, "application"),
    workflowTools: enabledToolNames(config, "workflow"),
    executionModes: EXECUTION_MODES.map((mode) => ({ ...mode })),
    delegation: {
      tools: enabledToolNames(config, "delegation"),
      providersEnabled: config.subagents,
      explicitOnly: false,
      automatic: true,
    },
    safetyBoundaries: [
      "All paths must remain inside the opened workspace and configured allowed roots.",
      "Use edit/write for file changes; restricted bash blocks direct file-write techniques.",
      "Do not expose secrets, credentials, databases, logs, sessions, or protected runtime state.",
      "Read-only agents may run automatically; write-capable agents require an authorized Task Writer, and full-access always requires confirmation.",
    ],
  };
}

export function unifiedWorkspaceInstruction(
  config: Pick<ServerConfig, "toolMode" | "subagents" | "widgets" | "readOnlyLab" | "workflowToolMode" | "artifactsEnabled" | "autoCommitAccepted">,
): string {
  const capabilities = unifiedWorkspaceCapabilities(config);
  return [
    "DevSpace Lab is the primary unified local coding workspace.",
    `Direct tools: ${capabilities.directTools.join(", ")}.`,
    `Application tools: ${capabilities.applicationTools.join(", ")}.`,
    `Workflow tools: ${capabilities.workflowTools.join(", ")}.`,
    "Start from the user's result, relevant context, desired output, and the few boundaries that prevent real problems; do not impose a fixed workflow form.",
    "When the user has not identified the exact local project directory, call list_allowed_roots before open_workspace and choose only a listed root or a directory under it.",
    "Pass the current request and intent to open_workspace; it automatically prepares the workflow before returning. Call prepare_work separately only when the request changes inside an already-open workspace. Automatically resume a unique match and show only a compact recovery card; ask only for ambiguity, a new Product Line, high-risk action, or long-term route change.",
    "Keep Product Line, Goal, Milestone, Plan, Task, Session IDs, and Skills internal unless the user asks or must make a decision.",
    "Use Skills silently only when the process materially affects safety or quality, or when the user explicitly names one.",
    "Checkpoint an active Writer after meaningful progress and hand it off before the final response when work remains, without asking the user to operate the lifecycle.",
    "Read-only agents may run automatically. A workspace-write agent requires an authorized Task Writer; full-access, material quota risk, scope expansion, and external effects require confirmation.",
    "Use edit for exact unique replacements and write only for new files or intentional full rewrites.",
    "Use bash only for tests, builds, Git inspection, search, and read-only environment inspection. Do not use shell redirection, heredocs, tee, in-place editors, interpreter snippets, or generated scripts to modify files.",
    "Before starting a Codex subagent, check live quota and require explicit override for CAUTION, BLOCKED, or unavailable results.",
    config.autoCommitAccepted
      ? "Standing commit authorization is active. After PASS acceptance, call commit_accepted_task without confirm so it commits exactly the accepted files. Never push."
      : "After PASS acceptance, use commit_accepted_task preview first and commit only after explicit user confirmation.",
    "Keep all paths inside the opened workspace and follow loaded AGENTS.md instructions and nested instruction files.",
  ].join(" ");
}

const RESTRICTED_SHELL_WRITE_PATTERNS: RegExp[] = [
  /(^|[^<])>>?/,
  /<<-?\s*\S+/,
  /(^|\s)tee(\s|$)/,
  /(^|\s)(sed|perl)\s+-i(?:\s|$)/,
  /(^|\s)(rm|mv|cp|touch|truncate|mkdir|mktemp|chmod|chown|install|patch|dd)(\s|$)/,
  /(^|\s)git\s+(add|am|apply|checkout|cherry-pick|clean|commit|merge|push|rebase|reset|restore|rm|tag)(\s|$)/,
  /(^|\s)docker\s+compose\s+(up|down|restart|rm)(\s|$)/,
  /(^|\s)(npm|pnpm|yarn|bun)\s+(add|install|remove|uninstall|update)(\s|$)/,
  /(^|\s)pip(3)?\s+(install|uninstall)(\s|$)/,
  /(^|\s)brew\s+(install|uninstall|upgrade)(\s|$)/,
  /(^|\s)node\s+(--eval|--print|-e|-p|-)(\s|$)/,
  /(^|\s)python(3(?:\.\d+)?)?\s+(-c|-)(\s|$)/,
  /(^|\s)ruby\s+(-e|-)(\s|$)/,
  /(^|\s)(curl|wget)\b[^\n]*(\s-o\s|\s--output\s|\s-O(?:\s|$))/,
  /(^|\s)(tar\s+[^\n]*-[^\s]*x|unzip)(\s|$)/,
];

export function restrictedShellBlockReason(command: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed) return "Empty command.";
  if (RESTRICTED_SHELL_WRITE_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return "Command blocked by the DevSpace Lab restricted-shell policy. Use edit or write for file changes.";
  }
  return undefined;
}
