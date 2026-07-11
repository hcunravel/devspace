import type { ServerConfig, ToolMode } from "./config.js";

export const WORKFLOW_TOOL_NAMES = [
  "search_skills",
  "resolve_skill",
  "get_plan",
  "update_plan",
  "get_goal",
  "create_goal",
  "update_goal",
  "write_workflow_report",
  "create_codex_task",
  "create_acceptance_report",
  "commit_accepted_task",
] as const;

export const DELEGATION_TOOL_NAMES = [
  "list_subagents",
  "check_codex_quota",
  "run_subagent_task",
  "show_subagent",
] as const;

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
  workflowTools: string[];
  executionModes: Array<{
    name: string;
    access: string;
    summary: string;
  }>;
  delegation: {
    tools: string[];
    providersEnabled: boolean;
    explicitOnly: true;
    automatic: false;
  };
  safetyBoundaries: string[];
}

export function directWorkspaceToolsEnabled(config: Pick<ServerConfig, "toolMode">): boolean {
  return config.toolMode !== "codex";
}

function directToolNames(toolMode: ToolMode): string[] {
  if (toolMode === "codex") {
    return ["read", "apply_patch", "exec_command", "write_stdin"];
  }

  return [
    "read",
    "edit",
    "write",
    "bash",
    ...(toolMode === "full" ? ["grep", "glob", "ls"] : []),
  ];
}

export function unifiedWorkspaceCapabilities(
  config: Pick<ServerConfig, "toolMode" | "subagents">,
): UnifiedWorkspaceCapabilities {
  return {
    primaryEntryPoint: "devspace-lab",
    directTools: directToolNames(config.toolMode),
    workflowTools: [...WORKFLOW_TOOL_NAMES],
    executionModes: EXECUTION_MODES.map((mode) => ({ ...mode })),
    delegation: {
      tools: [...DELEGATION_TOOL_NAMES],
      providersEnabled: config.subagents,
      explicitOnly: true,
      automatic: false,
    },
    safetyBoundaries: [
      "All paths must remain inside the opened workspace and configured allowed roots.",
      "Use edit/write for file changes; restricted bash blocks direct file-write techniques.",
      "Do not expose secrets, credentials, databases, logs, sessions, or protected runtime state.",
      "Never start a subagent unless the user explicitly requests or approves delegation.",
    ],
  };
}

export function unifiedWorkspaceInstruction(
  config: Pick<ServerConfig, "toolMode" | "subagents">,
): string {
  const capabilities = unifiedWorkspaceCapabilities(config);
  return [
    "DevSpace Lab is the primary unified local coding workspace.",
    `Direct tools: ${capabilities.directTools.join(", ")}.`,
    `Workflow tools: ${capabilities.workflowTools.join(", ")}.`,
    "Choose the execution mode from the user's request:",
    "- Audit: read-only investigation and verification.",
    "- Design: read-only plan with exact files, verification, rollback, and risks.",
    "- Direct Implementation: use edit/write directly only after explicit implementation approval, with clear files, bounded impact, and known verification.",
    "- Delegated Implementation: call run_subagent_task only after the user explicitly requests or approves delegation; make the selected profile/provider/session visible.",
    "For Direct Implementation, treat no more than 3 files and roughly 150 changed lines as advisory limits. Use Design or explicit delegation for broad refactors, migrations, unresolved cross-module failures, new core dependencies, or protected runtime changes.",
    "Never start codex-worker, codex-explorer, codex-qa-tester, Claude, OpenCode, or another provider automatically.",
    "Use edit for exact unique replacements and write only for new files or intentional full rewrites.",
    "Use bash only for tests, builds, Git inspection, search, and read-only environment inspection. Do not use shell redirection, heredocs, tee, in-place editors, interpreter snippets, or generated scripts to modify files.",
    "Before starting a Codex subagent, check live quota and require explicit override for CAUTION, BLOCKED, or unavailable results.",
    "After PASS acceptance, use commit_accepted_task preview first and commit only after explicit user confirmation.",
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
