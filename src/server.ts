import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import {
  createOAuthMetadata,
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { Request, Response } from "express";
import * as z from "zod/v4";
import { applyPatch } from "./apply-patch.js";
import { loadConfig, type ServerConfig, type WidgetMode } from "./config.js";
import {
  logEvent,
  requestIp,
  requestPath,
  commandPreview,
  sessionIdPrefix,
} from "./logger.js";
import {
  editFileTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  readFileTool,
  runShellTool,
  writeFileTool,
} from "./pi-tools.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { ProcessSessionManager, type ProcessSnapshot } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { formatPathForPrompt } from "./skills.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";
import {
  isLocalAgentProvider,
  loadLocalAgentProfiles,
  summarizeLocalAgentProfile,
  type LocalAgentProvider,
  type LocalAgentProfile,
} from "./local-agent-profiles.js";
import {
  assertLocalAgentProviderAvailable,
  formatLocalAgentProviderAvailabilitySummary,
  getLocalAgentProviderAvailabilitySnapshot,
  type LocalAgentProviderAvailability,
} from "./local-agent-availability.js";
import { runLocalAgentProvider } from "./local-agent-adapters.js";
import {
  formatAvailableLocalAgentTargets,
  resolveLocalAgentTarget,
} from "./local-agent-targets.js";
import {
  createLocalAgentStore,
  type LocalAgentRecord,
} from "./local-agent-store.js";
import type { LocalAgentRunResult } from "./local-agent-runtime.js";
import {
  buildSubagentTaskPrompt,
  resolveSubagentTask,
} from "./subagent-workflow.js";
import {
  checkCodexQuota,
  formatCodexQuotaAssessment,
  type CodexQuotaAssessment,
} from "./codex-quota.js";
import { commitAcceptedTask } from "./accepted-commit.js";
import {
  createAcceptanceReport,
  createCodexTask,
  createWorkflowGoal,
  formatGoal,
  formatPlan,
  getWorkflowGoal,
  getWorkflowPlan,
  resolveWorkflowSkill,
  searchWorkflowSkills,
  skillInstructions,
  updateWorkflowGoal,
  updateWorkflowPlan,
  writeWorkflowReport,
} from "./workflow-core.js";
import {
  directWorkspaceToolsEnabled,
  restrictedShellBlockReason,
  unifiedWorkspaceCapabilities,
  unifiedWorkspaceInstruction,
} from "./unified-capabilities.js";

type Transport = StreamableHTTPServerTransport;
const WORKSPACE_APP_URI = "ui://devspace/workspace-app.html";
const WORKSPACE_APP_MANIFEST_ENTRY = "workspace-app.html";
const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const EDIT_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const SHELL_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

interface RunningServer {
  app: ReturnType<typeof createMcpExpressApp>;
  config: ServerConfig;
  localAgentProviders: LocalAgentProviderAvailability[];
  close(): void;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface WorkspaceAppManifestEntry {
  file: string;
  css?: string[];
  isEntry?: boolean;
}

type WorkspaceAppManifest = Record<string, WorkspaceAppManifestEntry>;

interface DiffStats {
  additions: number;
  removals: number;
}

type ToolWidgetKind =
  | "workspace"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "directory"
  | "shell"
  | "show_changes";

interface ToolDefinitionMeta extends Record<string, unknown> {
  ui: {
    resourceUri: string;
    visibility: ["model"];
  };
}

type EmptyToolDefinitionMeta = Record<string, unknown> & {
  "ui/resourceUri"?: string;
};

interface ToolWidgetDescriptorMeta {
  _meta: ToolDefinitionMeta | EmptyToolDefinitionMeta;
}

function shouldAttachWidget(mode: WidgetMode, kind: ToolWidgetKind): boolean {
  switch (mode) {
    case "off":
      return false;
    case "changes":
      return kind === "workspace" || kind === "show_changes";
    case "full":
      return true;
  }
}

function toolWidgetDescriptorMeta(
  config: ServerConfig,
  kind: ToolWidgetKind,
): ToolWidgetDescriptorMeta {
  if (!shouldAttachWidget(config.widgets, kind)) return { _meta: {} };

  return {
    _meta: {
      ui: {
        resourceUri: WORKSPACE_APP_URI,
        visibility: ["model"],
      },
    },
  };
}

const toolNames = {
  openWorkspace: "open_workspace",
  read: "read",
  write: "write",
  edit: "edit",
  grep: "grep",
  glob: "glob",
  ls: "ls",
  shell: "bash",
} as const;

interface ToolLogFields {
  tool: string;
  workspaceId?: string;
  path?: string;
  workingDirectory?: string;
  command?: string;
  commandLength?: number;
  success: boolean;
  durationMs: number;
  error?: string;
}

function serverInstructions(config: ServerConfig): string {
  if (config.readOnlyLab) {
    return unifiedWorkspaceInstruction(config);
  }

  if (config.toolMode === "codex" && !config.readOnlyLab) {
    return `Use DevSpace as a local coding workspace. Call ${toolNames.openWorkspace} once per project folder or worktree and reuse its workspaceId. Use ${toolNames.read} for direct file reads, apply_patch for all file modifications, exec_command for inspection, tests, builds, and other commands, and write_stdin to poll or interact with running processes. Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope.`;
  }

  const inspection = config.toolMode !== "full"
    ? `In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use ${toolNames.shell} with command-line tools such as grep, rg, find, ls, and tree for search and directory inspection. `
    : `Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. `;

  const skills = config.skillsEnabled
    ? `When ${toolNames.openWorkspace} returns available skills and a task matches a skill, use ${toolNames.read} to read that skill's path before proceeding. Skill paths may be outside the workspace, but ${toolNames.read} only permits advertised SKILL.md files and files under already-loaded skill directories. `
    : "";

  const agentsMd = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in availableAgentsFiles, use ${toolNames.read} to inspect that instruction file and follow it. `;

  const showChanges =
    config.widgets === "changes"
      ? " After creating, editing, or overwriting files, call show_changes once after the related file changes are complete so the user can see the aggregate diff."
      : "";

  return `Use DevSpace as a local coding workspace. Call ${toolNames.openWorkspace} once per project folder or worktree to obtain a workspaceId. Reuse that same workspaceId for all later file, search, edit, write, show-changes, and shell tools in that folder; do not call ${toolNames.openWorkspace} again unless switching folders/worktrees, changing checkout/worktree mode, the workspaceId is rejected as unknown, or the user explicitly asks to reopen. ${agentsMd}${skills}${inspection}Prefer ${toolNames.edit} for targeted modifications, ${toolNames.write} only for new files or complete rewrites, and ${toolNames.shell} for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not create or modify files with ${toolNames.shell}; avoid shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or any command whose purpose is to write project files.${showChanges}`;
}
function resultOutputSchema(extra: z.ZodRawShape = {}): z.ZodRawShape {
  return {
    result: z
      .string()
      .describe(
        "Model-readable result text for follow-up reasoning and plain MCP hosts.",
      ),
    ...extra,
  };
}

const workspaceSkillOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
});

const workspaceAgentsFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const workspaceAvailableAgentsFileOutputSchema = z.object({
  path: z.string(),
});

const workspaceLocalAgentProviderOutputSchema = z.object({
  name: z.string(),
  available: z.boolean(),
  reason: z.string().optional(),
});

const workspaceLocalAgentOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  providerAvailable: z.boolean().optional(),
  providerUnavailableReason: z.string().optional(),
});

const workspaceCapabilitiesOutputSchema = z.object({
  primaryEntryPoint: z.literal("devspace-lab"),
  directTools: z.array(z.string()),
  workflowTools: z.array(z.string()),
  executionModes: z.array(z.object({
    name: z.string(),
    access: z.string(),
    summary: z.string(),
  })),
  delegation: z.object({
    tools: z.array(z.string()),
    providersEnabled: z.boolean(),
    explicitOnly: z.literal(true),
    automatic: z.literal(false),
  }),
  safetyBoundaries: z.array(z.string()),
});

const reviewFileOutputSchema = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  type: z.enum(["change", "rename-pure", "rename-changed", "new", "deleted"]),
  additions: z.number(),
  removals: z.number(),
});

const reviewSummaryOutputSchema = z.object({
  files: z.number(),
  additions: z.number(),
  removals: z.number(),
});

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function requestLogFields(req: Request, config: ServerConfig): Record<string, unknown> {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: req.header("referer"),
    contentLength: req.header("content-length"),
  };
}

function formatVisibleAgent(agent: {
  name: string;
  provider: string;
  model?: string;
  thinking?: string;
  providerAvailable?: boolean;
  providerUnavailableReason?: string;
}): string {
  const model = agent.model ? `, model ${agent.model}` : "";
  const thinking = agent.thinking ? `, thinking ${agent.thinking}` : "";
  const availability = agent.providerAvailable === false
    ? `, unavailable: ${agent.providerUnavailableReason ?? "provider unavailable"}`
    : "";
  return `${agent.name} (${agent.provider}${model}${thinking}${availability})`;
}

function formatUnavailableAgentProvider(provider: LocalAgentProviderAvailability): string {
  return `${provider.name} (${provider.reason ?? "unavailable"})`;
}

function formatLocalAgentLine(agent: Pick<
  LocalAgentRecord,
  "id" | "status" | "profileName" | "provider" | "model" | "thinking"
>): string {
  const model = agent.model ? ` ${agent.model}` : "";
  const thinking = agent.thinking ? ` thinking=${agent.thinking}` : "";
  return `${agent.id} ${agent.status} ${agent.profileName} ${agent.provider}${model}${thinking}`;
}

async function runLocalAgentProfile(
  profile: LocalAgentProfile,
  record: LocalAgentRecord,
  prompt: string,
): Promise<LocalAgentRunResult> {
  const body = profile.body.trim();
  const fullPrompt = body ? `${body}\n\nTask:\n${prompt}` : prompt;
  return runLocalAgentProvider(profile.provider, {
    prompt: fullPrompt,
    workspace: record.workspaceRoot,
    providerSessionId: record.providerSessionId,
    writeMode: "allowed",
    model: record.model ?? profile.model,
    thinking: record.thinking ?? profile.thinking,
  });
}

async function runRawLocalAgentProvider(
  record: LocalAgentRecord,
  prompt: string,
): Promise<LocalAgentRunResult> {
  if (record.profileName !== record.provider || !isLocalAgentProvider(record.provider)) {
    throw new Error(`Subagent profile not found: ${record.profileName}`);
  }

  return runLocalAgentProvider(record.provider, {
    prompt,
    workspace: record.workspaceRoot,
    providerSessionId: record.providerSessionId,
    writeMode: "allowed",
    model: record.model,
    thinking: record.thinking,
  });
}

function runSubagentTaskInBackground(config: ServerConfig, agentId: string, prompt: string): void {
  void (async () => {
    const store = createLocalAgentStore(config);
    try {
      const record = store.get(agentId);
      if (!record) throw new Error(`Unknown subagent id: ${agentId}`);
      store.update(record.id, { status: "running", error: undefined });
      const profiles = await loadLocalAgentProfiles(config, record.workspaceRoot);
      const profile = profiles.find((candidate) => candidate.name === record.profileName);
      const result = profile
        ? await runLocalAgentProfile(profile, record, prompt)
        : await runRawLocalAgentProvider(record, prompt);
      store.update(record.id, {
        providerSessionId: result.providerSessionId ?? undefined,
        status: "idle",
        latestResponse: result.finalResponse,
        error: undefined,
      });
    } catch (error) {
      const record = store.get(agentId);
      if (record) {
        store.update(record.id, {
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      store.close();
    }
  })();
}

function logToolCall(config: ServerConfig, fields: ToolLogFields): void {
  if (!config.logging.toolCalls) return;

  const { command, ...safeFields } = fields;
  logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
    ...safeFields,
    commandPreview: config.logging.shellCommands && command ? commandPreview(command) : undefined,
  });
}

function contentText(content: ToolContent[]): string {
  return content
    .filter(
      (item): item is { type: "text"; text: string } => item.type === "text",
    )
    .map((item) => item.text)
    .join("\n");
}

function toolErrorPreview(content: ToolContent[]): string | undefined {
  const text = contentText(content).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function logFailedToolResponse(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  content: ToolContent[],
  startedAt: number,
): void {
  logToolCall(config, {
    ...fields,
    success: false,
    durationMs: Math.round(performance.now() - startedAt),
    error: toolErrorPreview(content),
  });
}

function textBlock(text: string): ToolContent {
  return { type: "text", text };
}

function textSummary(content: ToolContent[]): {
  lines: number;
  characters: number;
} {
  const text = contentText(content);
  return {
    lines: text.length === 0 ? 0 : text.split("\n").length,
    characters: text.length,
  };
}

function findWorkspaceSkill(workspace: ReturnType<WorkspaceRegistry["getWorkspace"]>, skillName: string) {
  const normalized = skillName.trim().toLowerCase();
  return workspace.skills.find((skill) => skill.name.toLowerCase() === normalized);
}

function recommendedSkillFirstAction(skillName: string, topic: string): string {
  switch (skillName) {
    case "grill-me":
      return `Ask the first question about the user's desired outcome for ${topic}. Provide your recommended answer with the question.`;
    case "diagnose":
      return `Start with a read-only reproduction/evidence question for ${topic}. If the codebase can answer it, inspect relevant files before asking.`;
    case "zoom-out":
      return `Give a concise high-level framing for ${topic}, then identify the first concrete question needed to reduce ambiguity.`;
    default:
      return `Begin applying the ${skillName} skill to ${topic}.`;
  }
}

function skillConstraints(skillName: string): string[] {
  switch (skillName) {
    case "grill-me":
      return [
        "Ask one question at a time.",
        "Provide a recommended answer for every question.",
        "Do not implement changes.",
        "Do not write files.",
        "Inspect the codebase instead of asking when the answer is discoverable locally.",
      ];
    case "diagnose":
      return [
        "Read-only diagnosis only.",
        "Collect evidence before proposing a cause.",
        "Do not edit, write, install dependencies, manage services, or change runtime config.",
        "End with root cause, evidence, impact, and a Codex-ready fix prompt.",
      ];
    case "zoom-out":
      return [
        "Read-only analysis only.",
        "Prefer codebase evidence when available.",
        "Explain system shape, tradeoffs, and next decision points.",
        "Do not implement changes.",
      ];
    default:
      return [
        "Follow the skill instructions.",
        "Do not write files unless the user explicitly asks and the active DevSpace mode permits it.",
      ];
  }
}

function skillActivationText(input: {
  skillName: string;
  skillPath: string;
  instructions: string;
  topic: string;
}): string {
  const constraints = skillConstraints(input.skillName);
  return [
    `Activated skill: ${input.skillName}`,
    `Skill path: ${input.skillPath}`,
    `Topic: ${input.topic}`,
    "",
    "Skill instructions:",
    input.instructions.trim(),
    "",
    "Execution constraints:",
    ...constraints.map((constraint) => `- ${constraint}`),
    "",
    "Recommended first action:",
    recommendedSkillFirstAction(input.skillName, input.topic),
  ].join("\n");
}

function contentLineCount(content: string): number {
  if (content.length === 0) return 0;
  return content.endsWith("\n")
    ? content.slice(0, -1).split("\n").length
    : content.split("\n").length;
}

function countDiffStats(diff: string | undefined): DiffStats {
  if (!diff) return { additions: 0, removals: 0 };

  let additions = 0;
  let removals = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) removals++;
  }

  return { additions, removals };
}

function newFilePatch(path: string, content: string): string {
  const lines =
    content.length === 0
      ? []
      : content.endsWith("\n")
        ? content.slice(0, -1).split("\n")
        : content.split("\n");
  const hunkLength = lines.length;
  const hunkRange = hunkLength === 0 ? "+0,0" : `+1,${hunkLength}`;
  const body = lines.map((line) => `+${line}`).join("\n");

  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..0000000",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 ${hunkRange} @@`,
    body,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

function assetBaseUrl(config: ServerConfig): string {
  return `${config.publicBaseUrl.replace(/\/+$/, "")}/mcp-app-assets`;
}

function publicBaseUrl(config: ServerConfig): URL {
  const url = new URL(config.publicBaseUrl);
  if (!url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname}/`;
  }
  return url;
}

function uiManifestUrl(): URL {
  return new URL("../dist/ui/.vite/manifest.json", import.meta.url);
}

function readWorkspaceAppManifest(): WorkspaceAppManifest {
  return JSON.parse(readFileSync(uiManifestUrl(), "utf8")) as WorkspaceAppManifest;
}

function getWorkspaceAppManifestEntry(): WorkspaceAppManifestEntry {
  const manifest = readWorkspaceAppManifest();
  const entry = manifest[WORKSPACE_APP_MANIFEST_ENTRY];

  if (!entry?.file) {
    throw new Error(`Missing ${WORKSPACE_APP_MANIFEST_ENTRY} in UI manifest.`);
  }

  return entry;
}

function assetUrl(baseUrl: string, assetPath: string): string {
  return `${baseUrl}/${assetPath.replace(/^\/+/, "")}`;
}

function workspaceAppHtml(config: ServerConfig): string {
  const baseUrl = assetBaseUrl(config);
  const entry = getWorkspaceAppManifestEntry();
  const stylesheets = (entry.css ?? [])
    .map(
      (stylesheet) =>
        `    <link rel="stylesheet" crossorigin href="${assetUrl(baseUrl, stylesheet)}" />`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DevSpace Workspace</title>
    <script type="module" crossorigin src="${assetUrl(baseUrl, entry.file)}"></script>
${stylesheets}
  </head>
  <body>
    <main id="app" class="shell">
      <section class="empty">Waiting for a tool result.</section>
    </main>
  </body>
</html>`;
}

function appCsp(config: ServerConfig): {
  resourceDomains: string[];
  connectDomains: string[];
} {
  const publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, "");
  return {
    resourceDomains: [publicBaseUrl],
    connectDomains: [publicBaseUrl],
  };
}

function uiBuildDirectory(): string {
  return fileURLToPath(new URL("../dist/ui", import.meta.url));
}

function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

async function assertWorkspaceAppAssets(): Promise<void> {
  const entry = getWorkspaceAppManifestEntry();
  const candidates = [entry.file, ...(entry.css ?? [])].map(
    (assetPath) => new URL(`../dist/ui/${assetPath}`, import.meta.url),
  );

  for (const candidate of candidates) {
    await access(candidate);
  }
}

function processResult(snapshot: ProcessSnapshot): string {
  const status = snapshot.running
    ? `Process running with session ID ${snapshot.sessionId}.`
    : snapshot.signal
      ? `Process exited after signal ${snapshot.signal}.`
      : `Process exited with code ${snapshot.exitCode ?? "unknown"}.`;
  return snapshot.output ? `${snapshot.output.replace(/\n$/, "")}\n${status}` : status;
}

function processOutputSchema(): z.ZodRawShape {
  return resultOutputSchema({
    sessionId: z.number().optional(),
    running: z.boolean(),
    exitCode: z.number().int().optional(),
    signal: z.string().optional(),
    wallTimeMs: z.number().nonnegative(),
    outputTruncated: z.boolean(),
  });
}

function processToolResponse(
  tool: "exec_command" | "write_stdin",
  workspaceId: string,
  snapshot: ProcessSnapshot,
  summary: Record<string, unknown>,
) {
  const result = processResult(snapshot);
  const content = [textBlock(result)];
  const outputSummary = textSummary(snapshot.output ? [textBlock(snapshot.output)] : []);
  return {
    content,
    _meta: {
      tool,
      card: {
        workspaceId,
        summary: { ...summary, ...outputSummary },
        payload: { content },
      },
    },
    structuredContent: {
      result,
      sessionId: snapshot.sessionId,
      running: snapshot.running,
      exitCode: snapshot.exitCode,
      signal: snapshot.signal,
      wallTimeMs: snapshot.wallTimeMs,
      outputTruncated: snapshot.outputTruncated,
    },
  };
}

function registerCodexProcessTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
): void {
  registerAppTool(
    server,
    "exec_command",
    {
      title: "Execute command",
      description:
        "Run a command inside an open workspace. Returns its result when it exits during the yield window, otherwise returns a sessionId for write_stdin. Use this for file inspection, tests, builds, package scripts, and long-running processes. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        cmd: z.string().min(1).describe("Shell command to execute."),
        tty: z
          .boolean()
          .optional()
          .describe("Allocate a pseudo-terminal for interactive commands. Defaults to false."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Initial PTY width. Defaults to 80."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Initial PTY height. Defaults to 24."),
        workingDirectory: z
          .string()
          .optional()
          .describe("Working directory relative to the workspace root. Defaults to the workspace root."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait before returning a running session. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, cmd, tty, columns, rows, workingDirectory, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(workspace, workingDirectory);
      const snapshot = await processSessions.start({
        workspaceId,
        command: cmd,
        cwd,
        workspaceRoot: workspace.root,
        tty,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "exec_command",
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: cmd,
        commandLength: cmd.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse("exec_command", workspaceId, snapshot, {
        command: cmd,
        workingDirectory: workingDirectory ?? ".",
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      });
    },
  );

  registerAppTool(
    server,
    "write_stdin",
    {
      title: "Write to process",
      description:
        "Poll or write characters to a process returned by exec_command. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        sessionId: z.number().describe("Process session identifier returned by exec_command."),
        chars: z.string().optional().describe("Characters to write. Omit or pass an empty string to poll."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this width."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this height."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait for process output or completion. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, sessionId, chars, columns, rows, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      workspaces.getWorkspace(workspaceId);
      const snapshot = await processSessions.write({
        workspaceId,
        sessionId,
        chars,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "write_stdin",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse("write_stdin", workspaceId, snapshot, {
        sessionId,
        charactersWritten: chars?.length ?? 0,
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      });
    },
  );
}

export function createMcpServer(
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  localAgentProviders: LocalAgentProviderAvailability[],
): McpServer {
  const server = new McpServer(
    {
      name: "devspace",
      title: "DevSpace",
      version: "0.1.0",
      description:
        "Secure local coding workspace for MCP clients. Provides workspace-scoped file, search, edit, write, and shell tools.",
    },
    {
      instructions: serverInstructions(config),
    },
  );

  registerAppResource(
    server,
    "DevSpace Diff Card",
    WORKSPACE_APP_URI,
    {
      description: "Interactive card for viewing DevSpace file diffs.",
      _meta: {
        ui: {
          csp: appCsp(config),
        },
      },
    },
    async () => {
      await assertWorkspaceAppAssets();
      return {
        contents: [
          {
            uri: WORKSPACE_APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: workspaceAppHtml(config),
            _meta: {
              ui: {
                csp: appCsp(config),
              },
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Open a local project directory as a coding workspace. Call this once per project folder or worktree before reading, editing, searching, writing, showing changes, or running commands. Reuse the returned workspaceId for later calls in the same folder; do not call open_workspace again unless switching folders/worktrees, changing checkout/worktree mode, the workspaceId is rejected as unknown, or the user explicitly asks to reopen. By default this opens the actual checkout; set mode=\"worktree\" when the user asks for an isolated or parallel coding session. Returns a workspaceId, loaded root project instructions, and nested instruction file paths the model should read before working in those directories.",
      inputSchema: {
        path: z
          .string()
          .describe(
            "Absolute path, or a leading-tilde home path such as ~/project, to a local project directory inside an allowed root.",
          ),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe(
            "Defaults to checkout. Use checkout to work in the actual directory. Use worktree to create an isolated managed Git worktree for parallel work.",
          ),
        baseRef: z
          .string()
          .optional()
          .describe("Git ref to base a worktree on. Only used with mode=\"worktree\". Defaults to HEAD."),
      },
      outputSchema: {
        workspaceId: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        sourceRoot: z.string().optional(),
        worktree: z
          .object({
            path: z.string(),
            baseRef: z.string(),
            baseSha: z.string(),
            dirtySource: z.boolean(),
            detached: z.boolean(),
            managed: z.boolean(),
          })
          .optional(),
        agentsFiles: z.array(workspaceAgentsFileOutputSchema),
        availableAgentsFiles: z.array(workspaceAvailableAgentsFileOutputSchema),
        skills: z.array(workspaceSkillOutputSchema),
        agentProviders: z.array(workspaceLocalAgentProviderOutputSchema),
        agents: z.array(workspaceLocalAgentOutputSchema),
        capabilities: workspaceCapabilitiesOutputSchema,
        skillDiagnostics: z.array(z.unknown()),
        instruction: z.string(),
      },
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: true },
    },
    async ({ path, mode, baseRef }) => {
      const startedAt = performance.now();
      const { workspace, agentsFiles, availableAgentsFiles } = await workspaces.openWorkspace({ path, mode, baseRef });
      if (config.widgets === "changes") {
        void reviewCheckpoints.initializeWorkspace({
          workspaceId: workspace.id,
          root: workspace.root,
        });
      }
      const visibleSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));
      const visibleAgentProviders = config.subagents ? localAgentProviders : [];
      const visibleAgents = workspace.agentProfiles.map((profile) => {
        const summary = summarizeLocalAgentProfile(profile);
        const availability = visibleAgentProviders.find((provider) => provider.name === summary.provider);
        return {
          ...summary,
          providerAvailable: availability?.available,
          providerUnavailableReason: availability?.reason,
        };
      });
      const loadedAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));
      const availableAgentsFileOutputs = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));
      const capabilities = unifiedWorkspaceCapabilities(config);
      const instruction = config.readOnlyLab
        ? unifiedWorkspaceInstruction(config)
        : config.skillsEnabled
        ? "Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for this same folder unless this workspaceId stops working, the user asks to reopen, or you switch to a different folder/worktree. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file. When a task matches an available skill in skills, read its path before proceeding."
        : "Use this workspaceId in all subsequent tool calls for this project. Do not call open_workspace again for this same folder unless this workspaceId stops working, the user asks to reopen, or you switch to a different folder/worktree. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file.";
      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            `Opened workspace ${workspace.id}`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions: ${loadedAgentsFiles.map((file) => file.path).join(", ")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
              : undefined,
            visibleSkills.length > 0
              ? `Available skills: ${visibleSkills.map((skill) => skill.name).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => provider.available)
              ? `Available subagent providers: ${visibleAgentProviders.filter((provider) => provider.available).map((provider) => provider.name).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => !provider.available)
              ? `Unavailable subagent providers: ${visibleAgentProviders.filter((provider) => !provider.available).map(formatUnavailableAgentProvider).join(", ")}`
              : undefined,
            visibleAgents.length > 0
              ? `Available subagent profiles: ${visibleAgents.map(formatVisibleAgent).join(", ")}`
              : undefined,
            `Direct tools: ${capabilities.directTools.join(", ")}`,
            `Workflow tools: ${capabilities.workflowTools.join(", ")}`,
            `Execution modes: ${capabilities.executionModes.map((mode) => mode.name).join(", ")}`,
            capabilities.delegation.providersEnabled
              ? "Delegation: explicit only; configured providers are available but never started automatically."
              : "Delegation: explicit only; no subagent providers are enabled.",
            instruction,
          ].filter(Boolean).join("\n"),
        },
      ];
      logToolCall(config, {
        tool: "open_workspace",
        workspaceId: workspace.id,
        path: workspace.root,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: resultContent,
        _meta: {
          tool: "open_workspace",
          card: {
            workspaceId: workspace.id,
            root: workspace.root,
            path: workspace.root,
            summary: {
              agentsFiles: loadedAgentsFiles.length,
              availableAgentsFiles: availableAgentsFileOutputs.length,
              skills: visibleSkills.length,
              agentProviders: visibleAgentProviders.length,
              agents: visibleAgents.length,
              skillDiagnostics: workspace.skillDiagnostics.length,
            },
          },
        },
        structuredContent: {
          workspaceId: workspace.id,
          root: workspace.root,
          mode: workspace.mode,
          sourceRoot: workspace.sourceRoot,
          worktree: workspace.worktree,
          agentsFiles: loadedAgentsFiles,
          availableAgentsFiles: availableAgentsFileOutputs,
          skills: visibleSkills,
          agentProviders: visibleAgentProviders,
          agents: visibleAgents,
          capabilities,
          skillDiagnostics: workspace.skillDiagnostics,
          instruction,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.read,
    {
      title: "Read file",
      description:
        [
          "Read a file inside an open workspace. Use this for file inspection instead of shell commands like cat or sed. Call open_workspace first and pass workspaceId.",
          "Use this tool to inspect relevant AGENTS.md or CLAUDE.md files listed by open_workspace before working in nested directories.",
          config.skillsEnabled
            ? "If available skills were returned and a task matches one, read that skill's path before proceeding. Skill paths may be outside the workspace; only advertised SKILL.md files and files under already-loaded skill directories are readable."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe(
            config.skillsEnabled
              ? "File path to read, relative to the workspace root. May also be an advertised skill path from open_workspace skills."
              : "File path to read, relative to the workspace root.",
          ),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-indexed line number to start reading from."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const readPath = workspaces.resolveReadPath(workspace, input.path);
      const response = await readFileTool(
        { ...input, path: readPath.absolutePath },
        {
          cwd: workspace.root,
          root: workspace.root,
          readRoots: readPath.readRoots,
        },
      );

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }
      workspaces.markReadPathLoaded(workspace, readPath);

      const summary = {
        ...textSummary(response.content),
        offset: input.offset ?? 1,
        limited: input.limit !== undefined,
      };
      logToolCall(config, {
        tool: toolNames.read,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.read,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  registerAppTool(
    server,
    "run_skill",
    {
      title: "Run skill",
      description:
        "Activate an advertised workspace skill by exact name and return its SKILL.md instructions, execution constraints, and recommended first action. Use this when the user writes commands like /skill grill-me <topic>, /skill diagnose <problem>, or /skill zoom-out <topic>. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        skill: z
          .string()
          .min(1)
          .describe("Exact skill name from open_workspace, for example grill-me, diagnose, or zoom-out."),
        topic: z
          .string()
          .min(1)
          .describe("User topic, plan, or problem for the skill workflow."),
      },
      outputSchema: resultOutputSchema({
        skill: z.string(),
        skillPath: z.string(),
        topic: z.string(),
        recommendedFirstAction: z.string(),
        constraints: z.array(z.string()),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, skill: skillName, topic }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const skill = findWorkspaceSkill(workspace, skillName);

      if (!skill) {
        const available = workspace.skills.map((item) => item.name).sort().join(", ");
        const content = [textBlock(`Unknown skill: ${skillName}\nAvailable skills: ${available || "none"}`)];
        logFailedToolResponse(config, {
          tool: "run_skill",
          workspaceId,
          path: skillName,
        }, content, startedAt);
        return {
          content,
          isError: true,
          structuredContent: {
            result: contentText(content),
          },
        };
      }

      const instructions = readFileSync(skill.filePath, "utf8");
      const formattedPath = formatPathForPrompt(skill.filePath);
      const constraints = skillConstraints(skill.name);
      const recommendedFirstAction = recommendedSkillFirstAction(skill.name, topic);
      const result = skillActivationText({
        skillName: skill.name,
        skillPath: formattedPath,
        instructions,
        topic,
      });
      const content = [textBlock(result)];
      workspaces.markSkillActivated(workspace, skill);
      logToolCall(config, {
        tool: "run_skill",
        workspaceId,
        path: formattedPath,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content,
        _meta: {
          tool: "run_skill",
          card: {
            workspaceId,
            path: formattedPath,
            summary: {
              lines: contentLineCount(instructions),
              characters: instructions.length,
            },
            payload: { content },
          },
        },
        structuredContent: {
          result,
          skill: skill.name,
          skillPath: formattedPath,
          topic,
          recommendedFirstAction,
          constraints,
        },
      };
    },
  );

  registerAppTool(
    server,
    "search_skills",
    {
      title: "Search skills",
      description:
        "Search system, project, and global skills for workflow routing. Use this for /grill, /diagnose, /plan, /goal, /codex-task, or when choosing the right skill. Project skills take priority over global skills.",
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        query: z
          .string()
          .optional()
          .describe("Optional skill name or topic query."),
        limit: z
          .number()
          .int()
          .positive()
          .max(50)
          .optional()
          .describe("Maximum number of skills to return."),
      },
      outputSchema: resultOutputSchema({
        skills: z.array(z.object({
          name: z.string(),
          description: z.string(),
          source: z.enum(["system", "project", "global", "other"]),
          path: z.string(),
        })),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, query, limit }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const skills = searchWorkflowSkills({
        workspaceRoot: workspace.root,
        skills: workspace.skills,
        query,
        limit,
      });
      const visibleSkills = skills.map(({ name, description, source, path }) => ({
        name,
        description,
        source,
        path,
      }));
      const result = [
        `Found ${visibleSkills.length} skill(s).`,
        ...visibleSkills.map((skill) => `- ${skill.name} [${skill.source}] ${skill.path}: ${skill.description}`),
      ].join("\n");
      logToolCall(config, {
        tool: "search_skills",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          skills: visibleSkills,
        },
      };
    },
  );

  registerAppTool(
    server,
    "resolve_skill",
    {
      title: "Resolve skill",
      description:
        "Resolve one skill by name or alias and return its instructions. Use after search_skills before applying a workflow skill.",
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        nameOrAlias: z
          .string()
          .min(1)
          .describe("Skill name or slash alias, for example grill-me, /plan, /goal, or /codex-task."),
      },
      outputSchema: resultOutputSchema({
        skill: z.object({
          name: z.string(),
          description: z.string(),
          source: z.enum(["system", "project", "global", "other"]),
          path: z.string(),
        }),
        instructions: z.string(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, nameOrAlias }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const skill = resolveWorkflowSkill({
        workspaceRoot: workspace.root,
        skills: workspace.skills,
        nameOrAlias,
      });

      if (!skill) {
        const available = searchWorkflowSkills({ workspaceRoot: workspace.root, skills: workspace.skills, limit: 50 })
          .map((item) => item.name)
          .join(", ");
        const content = [textBlock(`Unknown skill: ${nameOrAlias}\nAvailable skills: ${available || "none"}`)];
        logFailedToolResponse(config, {
          tool: "resolve_skill",
          workspaceId,
          path: nameOrAlias,
        }, content, startedAt);
        return {
          content,
          isError: true,
          structuredContent: {
            result: contentText(content),
          },
        };
      }

      const instructions = skillInstructions(skill);
      const visibleSkill = {
        name: skill.name,
        description: skill.description,
        source: skill.source,
        path: skill.path,
      };
      const result = [
        `Resolved skill: ${skill.name} [${skill.source}]`,
        `Path: ${skill.path}`,
        "",
        instructions,
      ].join("\n");
      logToolCall(config, {
        tool: "resolve_skill",
        workspaceId,
        path: skill.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          skill: visibleSkill,
          instructions,
        },
      };
    },
  );

  registerAppTool(
    server,
    "get_plan",
    {
      title: "Get plan",
      description: "Read the current durable workflow plan for this workspace.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      },
      outputSchema: resultOutputSchema({
        plan: z.unknown().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const plan = await getWorkflowPlan(config.stateDir, workspace.root);
      const result = formatPlan(plan);
      logToolCall(config, {
        tool: "get_plan",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: { result, plan },
      };
    },
  );

  registerAppTool(
    server,
    "update_plan",
    {
      title: "Update plan",
      description:
        "Create or update the durable workflow plan. Reload get_plan first and pass expectedRevision to avoid overwriting another agent's plan.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        expectedRevision: z.number().int().min(0).describe("Current plan revision, or 0 when no plan exists."),
        title: z.string().min(1),
        summary: z.string().optional(),
        scopeIn: z.array(z.string()).default([]),
        scopeOut: z.array(z.string()).default([]),
        validation: z.array(z.string()).default([]),
        risks: z.array(z.string()).default([]),
        status: z.enum(["draft", "active", "completed", "archived"]).default("active"),
        steps: z.array(z.object({
          step: z.string().min(1),
          status: z.enum(["pending", "in_progress", "blocked", "completed", "skipped"]),
          note: z.string().optional(),
        })).min(1),
      },
      outputSchema: resultOutputSchema({
        plan: z.unknown(),
      }),
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const plan = await updateWorkflowPlan(config.stateDir, workspace.root, input);
      const result = formatPlan(plan);
      logToolCall(config, {
        tool: "update_plan",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: { result, plan },
      };
    },
  );

  registerAppTool(
    server,
    "get_goal",
    {
      title: "Get goal",
      description: "Read the current durable workflow goal for this workspace.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      },
      outputSchema: resultOutputSchema({
        goal: z.unknown().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const goal = await getWorkflowGoal(config.stateDir, workspace.root);
      const result = formatGoal(goal);
      logToolCall(config, {
        tool: "get_goal",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: { result, goal },
      };
    },
  );

  registerAppTool(
    server,
    "create_goal",
    {
      title: "Create goal",
      description: "Create a durable workflow goal when no active goal exists.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        objective: z.string().min(1),
        scopeIn: z.array(z.string()).default([]),
        scopeOut: z.array(z.string()).default([]),
        successCriteria: z.array(z.string()).default([]),
        verification: z.array(z.string()).default([]),
        stopConditions: z.array(z.string()).default([]),
        currentSummary: z.string().optional(),
        status: z.enum(["active", "blocked", "completed", "archived"]).optional(),
      },
      outputSchema: resultOutputSchema({
        goal: z.unknown(),
      }),
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const goal = await createWorkflowGoal(config.stateDir, workspace.root, input);
      const result = formatGoal(goal);
      logToolCall(config, {
        tool: "create_goal",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: { result, goal },
      };
    },
  );

  registerAppTool(
    server,
    "update_goal",
    {
      title: "Update goal",
      description:
        "Update the current durable workflow goal. Reload get_goal first and pass expectedRevision to avoid overwriting another agent's goal.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        expectedRevision: z.number().int().min(1),
        objective: z.string().min(1).optional(),
        scopeIn: z.array(z.string()).optional(),
        scopeOut: z.array(z.string()).optional(),
        successCriteria: z.array(z.string()).optional(),
        verification: z.array(z.string()).optional(),
        stopConditions: z.array(z.string()).optional(),
        currentSummary: z.string().optional(),
        status: z.enum(["active", "blocked", "completed", "archived"]).optional(),
      },
      outputSchema: resultOutputSchema({
        goal: z.unknown(),
      }),
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const goal = await updateWorkflowGoal(config.stateDir, workspace.root, input);
      const result = formatGoal(goal);
      logToolCall(config, {
        tool: "update_goal",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: { result, goal },
      };
    },
  );

  registerAppTool(
    server,
    "write_workflow_report",
    {
      title: "Write workflow report",
      description:
        "Write a workflow report under reports/devspace-workflow/<type>/. Use for grill, diagnose, plan, goal, and handoff outputs.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        type: z.enum(["grill", "diagnose", "plan", "goal", "codex-task", "acceptance", "handoff"]),
        topic: z.string().min(1),
        content: z.string().min(1),
      },
      outputSchema: resultOutputSchema({
        path: z.string(),
        relativePath: z.string(),
      }),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, type, topic, content: reportContent }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const written = await writeWorkflowReport({
        workspaceRoot: workspace.root,
        type,
        topic,
        content: reportContent,
      });
      const result = `Wrote workflow report: ${written.relativePath}`;
      logToolCall(config, {
        tool: "write_workflow_report",
        workspaceId,
        path: written.relativePath,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          path: written.path,
          relativePath: written.relativePath,
        },
      };
    },
  );

  registerAppTool(
    server,
    "create_acceptance_report",
    {
      title: "Create acceptance report",
      description:
        "Write an acceptance report for a completed Codex task under reports/devspace-workflow/acceptance/. Use after inspecting the source codex-task, git status, changed files, verification output, and relevant artifacts. Record exact acceptedFiles so a later safe commit can remain scoped.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        source: z.string().optional().describe("Optional source codex-task path or filename under reports/devspace-workflow/codex-task. If omitted, exactly one codex-task must exist."),
        verdict: z.enum(["PASS", "FAIL", "NEEDS_FIX"]),
        summary: z.string().min(1),
        acceptedFiles: z.array(z.string()).default([]).describe("Exact workspace-relative files covered by this acceptance verdict."),
        checks: z.array(z.string()).default([]),
        issues: z.array(z.string()).default([]),
        evidence: z.array(z.string()).default([]),
        nextSteps: z.array(z.string()).default([]),
        content: z.string().optional().describe("Optional complete acceptance report markdown. If omitted, a standard report is generated."),
      },
      outputSchema: resultOutputSchema({
        needsSourceSelection: z.boolean(),
        candidates: z.array(z.string()).optional(),
        path: z.string().optional(),
        relativePath: z.string().optional(),
        sourcePath: z.string().optional(),
        verdict: z.enum(["PASS", "FAIL", "NEEDS_FIX"]).optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, source, verdict, summary, acceptedFiles, checks, issues, evidence, nextSteps, content: reportContent }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const report = await createAcceptanceReport({
        workspaceRoot: workspace.root,
        source,
        verdict,
        summary,
        acceptedFiles,
        checks,
        issues,
        evidence,
        nextSteps,
        content: reportContent,
      });

      if (report.needsSourceSelection) {
        const result = [
          report.message,
          report.candidates.length > 0 ? "Candidates:" : undefined,
          ...report.candidates.map((candidate) => `- ${candidate}`),
        ].filter(Boolean).join("\n");
        logToolCall(config, {
          tool: "create_acceptance_report",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return {
          content: [textBlock(result)],
          structuredContent: {
            result,
            needsSourceSelection: true,
            candidates: report.candidates,
          },
        };
      }

      const result = [
        `Wrote acceptance report: ${report.relativePath}`,
        `Verdict: ${report.verdict}`,
      ].join("\n");
      logToolCall(config, {
        tool: "create_acceptance_report",
        workspaceId,
        path: report.relativePath,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          needsSourceSelection: false,
          path: report.path,
          relativePath: report.relativePath,
          sourcePath: report.sourcePath,
          verdict: report.verdict,
        },
      };
    },
  );

  registerAppTool(
    server,
    "commit_accepted_task",
    {
      title: "Commit accepted task",
      description:
        "Preview or create a narrow Git commit for files covered by a PASS acceptance report. Always call with confirm=false first, show the preview to the user, then call with confirm=true only after explicit user confirmation. Never pushes.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        acceptance: z.string().default("latest").describe("Acceptance report path/filename under reports/devspace-workflow/acceptance, or latest."),
        files: z.array(z.string()).optional().describe("Exact accepted files. Usually omitted when the report has an Accepted Files section; required for legacy reports."),
        message: z.string().min(1).max(200).describe("Single-line Git commit message."),
        confirm: z.boolean().default(false).describe("False returns a no-write preview. True commits after explicit user approval."),
      },
      outputSchema: resultOutputSchema({
        acceptancePath: z.string(),
        acceptanceRelativePath: z.string(),
        files: z.array(z.string()),
        message: z.string(),
        confirmed: z.boolean(),
        committed: z.boolean(),
        commit: z.string().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, acceptance, files, message, confirm }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const commit = await commitAcceptedTask({
        workspaceRoot: workspace.root,
        acceptance,
        files,
        message,
        confirm,
      });
      const result = [
        commit.committed ? `Committed accepted task: ${commit.commit}` : "Accepted commit preview; no Git changes made.",
        `Acceptance: ${commit.acceptanceRelativePath}`,
        `Files: ${commit.files.join(", ")}`,
        `Message: ${commit.message}`,
        commit.committed ? "Push: not performed" : "Next: ask the user to confirm, then repeat with confirm=true.",
      ].join("\n");
      logToolCall(config, {
        tool: "commit_accepted_task",
        workspaceId,
        path: commit.acceptanceRelativePath,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: { result, ...commit },
      };
    },
  );

  registerAppTool(
    server,
    "create_codex_task",
    {
      title: "Create Codex task",
      description:
        "Create a Codex-ready task under reports/devspace-workflow/codex-task/. If multiple source reports exist and source is omitted, ask the user which source to use.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        source: z.string().optional().describe("Optional source report path or filename under reports/devspace-workflow/{grill,diagnose,plan}."),
        topic: z.string().optional().describe("Optional task topic used for title, routing, and filename."),
        codexTaskMarkdown: z.string().optional().describe("Optional complete ## Codex Task markdown. If omitted, one is derived from the source report."),
      },
      outputSchema: resultOutputSchema({
        needsSourceSelection: z.boolean(),
        candidates: z.array(z.string()).optional(),
        path: z.string().optional(),
        relativePath: z.string().optional(),
        routing: z.unknown().optional(),
        sourcePath: z.string().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, source, topic, codexTaskMarkdown }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const task = await createCodexTask({
        workspaceRoot: workspace.root,
        source,
        topic,
        codexTaskMarkdown,
      });

      if (task.needsSourceSelection) {
        const result = [
          task.message,
          task.candidates.length > 0 ? "Candidates:" : undefined,
          ...task.candidates.map((candidate) => `- ${candidate}`),
        ].filter(Boolean).join("\n");
        logToolCall(config, {
          tool: "create_codex_task",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return {
          content: [textBlock(result)],
          structuredContent: {
            result,
            needsSourceSelection: true,
            candidates: task.candidates,
          },
        };
      }

      const result = [
        `Wrote Codex task: ${task.relativePath}`,
        `Recommended model: ${task.routing.model}`,
        `Recommended effort: ${task.routing.effort}`,
      ].join("\n");
      logToolCall(config, {
        tool: "create_codex_task",
        workspaceId,
        path: task.relativePath,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          needsSourceSelection: false,
          path: task.path,
          relativePath: task.relativePath,
          routing: task.routing,
          sourcePath: task.sourcePath,
        },
      };
    },
  );

  registerAppTool(
    server,
    "check_codex_quota",
    {
      title: "Check Codex quota",
      description:
        "Read live Codex five-hour and weekly quota, estimate the selected task's demand from its task file and routing, and return READY, CAUTION, BLOCKED, or UNAVAILABLE. Call before starting a Codex subagent.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        task: z.string().default("latest").describe("Codex task path/filename under reports/devspace-workflow/codex-task, or latest."),
        model: z.string().optional().describe("Optional model override. Defaults to task routing."),
        thinking: z.string().optional().describe("Optional thinking override. Defaults to task routing."),
      },
      outputSchema: resultOutputSchema({
        taskPath: z.string(),
        taskRelativePath: z.string(),
        assessment: z.unknown(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ workspaceId, task, model, thinking }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const resolvedTask = await resolveSubagentTask({ workspaceRoot: workspace.root, task });
      const assessment = await checkCodexQuota({
        taskContent: resolvedTask.content,
        model: model ?? resolvedTask.routing.model,
        thinking: thinking ?? resolvedTask.routing.thinking,
      });
      const result = [
        `Task: ${resolvedTask.relativePath}`,
        formatCodexQuotaAssessment(assessment),
      ].join("\n");
      logToolCall(config, {
        tool: "check_codex_quota",
        workspaceId,
        path: resolvedTask.relativePath,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          taskPath: resolvedTask.path,
          taskRelativePath: resolvedTask.relativePath,
          assessment,
        },
      };
    },
  );

  registerAppTool(
    server,
    "list_subagents",
    {
      title: "List subagents",
      description:
        "List local subagent sessions for this workspace. Use before or after run_subagent_task to see codex-worker and other agent runs without shelling out to devspace agents ls.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      },
      outputSchema: resultOutputSchema({
        agents: z.array(z.object({
          id: z.string(),
          status: z.string(),
          profileName: z.string(),
          provider: z.string(),
          model: z.string().optional(),
          thinking: z.string().optional(),
          updatedAt: z.string(),
        })),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const store = createLocalAgentStore(config);
      try {
        const agents = store.list({ workspaceId, workspaceRoot: workspace.root });
        const visibleAgents = agents.map((agent) => ({
          id: agent.id,
          status: agent.status,
          profileName: agent.profileName,
          provider: agent.provider,
          model: agent.model,
          thinking: agent.thinking,
          updatedAt: agent.updatedAt,
        }));
        const result = visibleAgents.length > 0
          ? visibleAgents.map((agent) => formatLocalAgentLine(agent)).join("\n")
          : "No subagent sessions found for this workspace.";
        logToolCall(config, {
          tool: "list_subagents",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content: [textBlock(result)],
          structuredContent: { result, agents: visibleAgents },
        };
      } finally {
        store.close();
      }
    },
  );

  registerAppTool(
    server,
    "run_subagent_task",
    {
      title: "Run subagent task",
      description:
        "Start a local subagent, usually codex-worker, on a Codex task file using natural-language inputs. Defaults to the latest reports/devspace-workflow/codex-task/*.md and auto-applies that task's recommended model/effort unless overridden. Codex runs receive a live quota preflight and do not start on CAUTION, BLOCKED, or unavailable results without explicit allowQuotaRisk approval.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        agent: z.string().default("codex-worker").describe("Subagent profile, provider, or existing agent id. Defaults to codex-worker."),
        task: z.string().default("latest").describe("Codex task path/filename under reports/devspace-workflow/codex-task, or latest."),
        prompt: z.string().optional().describe("Optional extra natural-language instruction to append to the task prompt."),
        model: z.string().optional().describe("Optional model override, for example gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, or a supported fallback model. Defaults to the task routing or profile."),
        thinking: z.string().optional().describe("Optional thinking override, for example low, medium, high, xhigh, max, or ultra when supported by the selected model. Defaults to the task routing or profile."),
        allowQuotaRisk: z.boolean().default(false).describe("Explicit user-approved override for CAUTION, BLOCKED, or unavailable Codex quota preflight results."),
      },
      outputSchema: resultOutputSchema({
        agentId: z.string(),
        status: z.string(),
        profileName: z.string(),
        provider: z.string(),
        model: z.string().optional(),
        thinking: z.string().optional(),
        taskPath: z.string(),
        taskRelativePath: z.string(),
        quotaAssessment: z.unknown().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ workspaceId, agent, task, prompt, model, thinking, allowQuotaRisk }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const resolvedTask = await resolveSubagentTask({
        workspaceRoot: workspace.root,
        task,
      });
      const subagentPrompt = buildSubagentTaskPrompt({
        taskRelativePath: resolvedTask.relativePath,
        extraPrompt: prompt,
      });
      const store = createLocalAgentStore(config);

      try {
        const existing = store.get(agent);
        let target: ReturnType<typeof resolveLocalAgentTarget>;
        let provider: LocalAgentProvider;
        let effectiveModel: string | undefined;
        let effectiveThinking: string | undefined;

        if (existing) {
          if (!isLocalAgentProvider(existing.provider)) {
            throw new Error(`Unknown subagent provider for existing session: ${existing.provider}`);
          }
          provider = existing.provider;
          effectiveModel = model ?? resolvedTask.routing.model ?? existing.model;
          effectiveThinking = thinking ?? resolvedTask.routing.thinking ?? existing.thinking;
        } else {
          target = resolveLocalAgentTarget(
            agent,
            workspace.agentProfiles,
            model ?? resolvedTask.routing.model,
            thinking ?? resolvedTask.routing.thinking,
          );
          if (!target) {
            throw new Error(
              `Unknown subagent profile, provider, or id: ${agent}. Available ${formatAvailableLocalAgentTargets(workspace.agentProfiles)}`,
            );
          }
          provider = target.provider;
          effectiveModel = target.model;
          effectiveThinking = target.thinking;
        }
        assertLocalAgentProviderAvailable(provider);

        let quotaAssessment: CodexQuotaAssessment | undefined;
        if (provider === "codex") {
          quotaAssessment = await checkCodexQuota({
            taskContent: resolvedTask.content,
            model: effectiveModel,
            thinking: effectiveThinking,
          });
          if (quotaAssessment.verdict !== "READY" && !allowQuotaRisk) {
            throw new Error([
              formatCodexQuotaAssessment(quotaAssessment),
              "Codex worker was not started.",
              "Ask the user to wait for reset, lower model/thinking, split the task, or explicitly approve allowQuotaRisk=true.",
            ].join("\n"));
          }
        }

        let record: LocalAgentRecord;
        if (existing) {
          record = store.update(existing.id, {
            status: "starting",
            model: effectiveModel,
            thinking: effectiveThinking,
            latestResponse: undefined,
            error: undefined,
          });
        } else {
          record = store.create({
            workspaceId,
            workspaceRoot: workspace.root,
            profileName: target!.name,
            provider: target!.provider,
            model: effectiveModel,
            thinking: effectiveThinking,
          });
        }

        runSubagentTaskInBackground(config, record.id, subagentPrompt);
        const running = { ...record, status: "running" as const };
        const result = [
          `Started subagent: ${formatLocalAgentLine(running)}`,
          `Task: ${resolvedTask.relativePath}`,
          quotaAssessment ? `Quota: ${quotaAssessment.verdict}${allowQuotaRisk && quotaAssessment.verdict !== "READY" ? " (explicit override)" : ""}` : undefined,
          `Show result: show_subagent agentId=${record.id}`,
        ].filter((line): line is string => line !== undefined).join("\n");
        logToolCall(config, {
          tool: "run_subagent_task",
          workspaceId,
          path: resolvedTask.relativePath,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content: [textBlock(result)],
          structuredContent: {
            result,
            agentId: record.id,
            status: "running",
            profileName: record.profileName,
            provider: record.provider,
            model: record.model,
            thinking: record.thinking,
            taskPath: resolvedTask.path,
            taskRelativePath: resolvedTask.relativePath,
            quotaAssessment,
          },
        };
      } finally {
        store.close();
      }
    },
  );

  registerAppTool(
    server,
    "show_subagent",
    {
      title: "Show subagent",
      description:
        "Show a local subagent session status and final response. Use after run_subagent_task. If the agent is still running, call again later.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        agentId: z.string().min(1).describe("Subagent id or provider session id/prefix returned by run_subagent_task."),
        waitSeconds: z.number().int().min(0).max(20).default(3).describe("Optional short wait before returning, useful right after starting a task."),
      },
      outputSchema: resultOutputSchema({
        agent: z.object({
          id: z.string(),
          status: z.string(),
          profileName: z.string(),
          provider: z.string(),
          model: z.string().optional(),
          thinking: z.string().optional(),
          providerSessionId: z.string().optional(),
          updatedAt: z.string(),
        }),
        finalResponse: z.string().optional(),
        error: z.string().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, agentId, waitSeconds }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const store = createLocalAgentStore(config);

      try {
        let record = store.get(agentId);
        if (!record || record.workspaceRoot !== workspace.root) {
          throw new Error(`Unknown subagent id for this workspace: ${agentId}`);
        }
        const deadline = Date.now() + waitSeconds * 1000;
        while ((record.status === "starting" || record.status === "running") && Date.now() < deadline) {
          await new Promise((resolveSleep) => setTimeout(resolveSleep, 500));
          record = store.get(agentId) ?? record;
        }

        const visibleAgent = {
          id: record.id,
          status: record.status,
          profileName: record.profileName,
          provider: record.provider,
          model: record.model,
          thinking: record.thinking,
          providerSessionId: record.providerSessionId,
          updatedAt: record.updatedAt,
        };
        const result = [
          formatLocalAgentLine(record),
          record.latestResponse ? "" : undefined,
          record.latestResponse,
          record.error ? "" : undefined,
          record.error ? `Error: ${record.error}` : undefined,
          (record.status === "starting" || record.status === "running")
            ? `No final response yet. Call show_subagent again with agentId=${record.id}.`
            : undefined,
        ].filter((line): line is string => line !== undefined).join("\n");
        logToolCall(config, {
          tool: "show_subagent",
          workspaceId,
          path: record.id,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content: [textBlock(result)],
          structuredContent: {
            result,
            agent: visibleAgent,
            finalResponse: record.latestResponse,
            error: record.error,
          },
        };
      } finally {
        store.close();
      }
    },
  );

  if (directWorkspaceToolsEnabled(config)) {
  registerAppTool(
    server,
    toolNames.write,
    {
      title: "Write file",
      description:
        `Create or completely overwrite a file inside an open workspace. Prefer ${toolNames.edit} for targeted changes to existing files. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      workspaces.resolvePath(workspace, input.path);
      const response = await writeFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.write,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const patch = newFilePatch(input.path, input.content);
      const stats = countDiffStats(patch);
      const summary = {
        ...stats,
        lines: contentLineCount(input.content),
        characters: input.content.length,
      };
      logToolCall(config, {
        tool: toolNames.write,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.write,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: response.content,
              patch,
            },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.edit,
    {
      title: "Edit file",
      description:
        `Edit one file inside an open workspace by replacing exact text blocks. Prefer this over ${toolNames.write} for targeted changes. Each oldText must match a unique, non-overlapping region of the original file; merge nearby changes into one edit and keep oldText as small as possible while still unique. Call open_workspace first and pass workspaceId.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        path: z
          .string()
          .describe("File path to edit, relative to the workspace root."),
        edits: z
          .array(
            z.object({
              oldText: z
                .string()
                .describe(
                  "Exact text to replace. Must match uniquely in the original file.",
                ),
              newText: z.string().describe("Replacement text."),
            }),
          )
          .min(1),
      },
      outputSchema: resultOutputSchema({
        status: z.literal("applied"),
      }),
      ...toolWidgetDescriptorMeta(config, "edit"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      workspaces.resolvePath(workspace, input.path);
      const response = await editFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.edit,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const stats = countDiffStats(
        response.details?.patch ?? response.details?.diff,
      );
      const summary = {
        ...stats,
        editCount: input.edits.length,
      };
      const editResultText = `Edited ${input.path} (+${stats.additions} -${stats.removals}).`;
      const editContent = [textBlock(editResultText)];
      logToolCall(config, {
        tool: toolNames.edit,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: editContent,
        _meta: {
          tool: toolNames.edit,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              diff: response.details?.diff,
              patch: response.details?.patch,
            },
          },
        },
        structuredContent: {
          status: "applied",
          result: contentText(editContent),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex") {
    registerAppTool(
      server,
      "apply_patch",
      {
        title: "Apply patch",
        description:
          "Apply one Codex-style patch inside an open workspace. Supports adding, overwriting, updating, deleting, and moving files. Earlier successful file changes remain if a later patch action fails. Use this for all file modifications. Paths must be relative to the workspace. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          patch: z
            .string()
            .describe("Patch text enclosed by *** Begin Patch and *** End Patch markers."),
        },
        outputSchema: resultOutputSchema({
          additions: z.number(),
          removals: z.number(),
          files: z.array(
            z.object({
              path: z.string(),
              previousPath: z.string().optional(),
              operation: z.enum(["add", "update", "delete", "move"]),
            }),
          ),
        }),
        ...toolWidgetDescriptorMeta(config, "edit"),
        annotations: EDIT_TOOL_ANNOTATIONS,
      },
      async ({ workspaceId, patch }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const applied = await applyPatch(workspace.root, patch);
        const paths = applied.files.map((file) => file.path).join(", ");
        const result = `Applied patch to ${applied.files.length} file(s): ${paths}`;
        const content = [textBlock(result)];
        const displayPath = applied.files.length === 1
          ? applied.files[0]?.path
          : `${applied.files.length} files`;

        logToolCall(config, {
          tool: "apply_patch",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "apply_patch",
            card: {
              workspaceId,
              path: displayPath,
              summary: {
                files: applied.files.length,
                additions: applied.additions,
                removals: applied.removals,
              },
              payload: { patch: applied.patch },
            },
          },
          structuredContent: {
            result,
            additions: applied.additions,
            removals: applied.removals,
            files: applied.files,
          },
        };
      },
    );
  }

  if (config.widgets === "changes") {
    registerAppTool(
      server,
      "show_changes",
      {
        title: "Show changes",
        description:
          "Show aggregate file changes in an open workspace since the last shown checkpoint or since the workspace was opened. After you create, edit, or overwrite files, call this once when the related file changes are complete so the user can inspect the combined diff.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          since: z
            .enum(["last_shown", "workspace_open"])
            .optional()
            .describe("Defaults to last_shown. Use workspace_open to compare against the initial open_workspace checkpoint."),
          markReviewed: z
            .boolean()
            .optional()
            .describe("Defaults to true. When true, advances the last shown checkpoint to the current workspace state."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "show_changes"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, since, markReviewed }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const review = await reviewCheckpoints.reviewChanges({
          workspaceId,
          root: workspace.root,
          since: since ?? "last_shown",
          markReviewed: markReviewed ?? true,
        });

        const content = [textBlock(review.result)];
        logToolCall(config, {
          tool: "show_changes",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "show_changes",
            card: {
              workspaceId,
              summary: review.summary,
              files: review.files,
              payload: {
                patch: review.patch,
              },
            },
          },
          structuredContent: {
            result: contentText(content),
          },
        };
      },
    );
  }

  if (config.toolMode === "full") {
    registerAppTool(
      server,
      toolNames.grep,
      {
        title: "Grep",
        description:
          "Search file contents inside an open workspace. Use this before broad reads when looking for symbols, text, or usage sites. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("Search pattern."),
          path: z
            .string()
            .optional()
            .describe(
              "Optional path or glob scope relative to the workspace root.",
            ),
          include: z.string().optional().describe("Optional include glob."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await grepFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.grep,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.grep,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.grep,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );

    registerAppTool(
      server,
      toolNames.glob,
      {
        title: "Glob",
        description:
          "Find files by glob pattern inside an open workspace. Use this to discover filenames or narrow file sets before reading. Respects project ignore rules. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          pattern: z.string().describe("File glob pattern."),
          path: z
            .string()
            .optional()
            .describe("Optional path scope relative to the workspace root."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await findFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.glob,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.glob,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.glob,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );

    registerAppTool(
      server,
      toolNames.ls,
      {
        title: "Ls",
        description:
          "List a directory inside an open workspace. Use this for directory inspection before reading files. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          path: z
            .string()
            .describe(
              "Directory path to list, relative to the workspace root.",
            ),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "directory"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        workspaces.resolvePath(workspace, input.path);
        const response = await listDirectoryTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.ls,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = textSummary(response.content);
        logToolCall(config, {
          tool: toolNames.ls,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.ls,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );
  }

  if (config.toolMode !== "codex") {
  registerAppTool(
    server,
    toolNames.shell,
    {
      title: "Bash",
      description: config.toolMode !== "full"
        ? `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, search, file discovery, and directory inspection. In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use command-line tools such as grep, rg, find, ls, and tree for those read-only inspection actions. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read} for direct file reads. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`
        : `Run a shell command inside an open workspace. Use only for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. Call open_workspace first and pass workspaceId. This is powerful local execution and should only be exposed behind strong authentication.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe("Workspace identifier returned by open_workspace."),
        command: z
          .string()
          .describe(
            `Shell command to run. Must not create or modify project files; use ${toolNames.edit} or ${toolNames.write} for file changes.`,
          ),
        workingDirectory: z
          .string()
          .optional()
          .describe(
            "Optional working directory relative to the workspace root. Defaults to the workspace root.",
          ),
        timeout: z
          .number()
          .positive()
          .max(300)
          .optional()
          .describe("Timeout in seconds. Defaults to 30, max 300."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, workingDirectory, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(
        workspace,
        workingDirectory,
      );
      if (config.readOnlyLab) {
        const blockReason = restrictedShellBlockReason(input.command);
        if (blockReason) {
          const content = [textBlock(blockReason)];
          logFailedToolResponse(config, {
            tool: toolNames.shell,
            workspaceId,
            workingDirectory: workingDirectory ?? ".",
            command: input.command,
            commandLength: input.command.length,
          }, content, startedAt);
          return {
            content,
            isError: true,
            structuredContent: {
              result: contentText(content),
            },
          };
        }
        input.timeout = Math.min(input.timeout ?? 30, 60);
      }
      const response = await runShellTool(input, {
        cwd,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: input.command,
          commandLength: input.command.length,
        }, response.content, startedAt);
        return response;
      }

      const summary = {
        command: input.command,
        workingDirectory: workingDirectory ?? ".",
        ...textSummary(response.content),
      };
      logToolCall(config, {
        tool: toolNames.shell,
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: input.command,
        commandLength: input.command.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.shell,
          card: {
            workspaceId,
            path: workingDirectory,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex" && !config.readOnlyLab) {
    registerCodexProcessTools(server, config, workspaces, processSessions);
  }

  return server;
}

export function createServer(config = loadConfig()): RunningServer {
  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));
  const app = createMcpExpressApp({
    host: config.host,
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  const transports = new Map<string, Transport>();
  const issuerUrl = publicBaseUrl(config);
  const mcpUrl = new URL("mcp", issuerUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);
  const oauthMetadataBase = createOAuthMetadata({
    provider: oauthProvider,
    issuerUrl,
    baseUrl: issuerUrl,
    scopesSupported: config.oauth.scopes,
  });
  const oauthMetadata = {
    ...oauthMetadataBase,
    issuer: issuerUrl.href,
    authorization_endpoint: new URL("authorize", issuerUrl).href,
    token_endpoint: new URL("token", issuerUrl).href,
    registration_endpoint: oauthMetadataBase.registration_endpoint
      ? new URL("register", issuerUrl).href
      : undefined,
    revocation_endpoint: oauthMetadataBase.revocation_endpoint
      ? new URL("revoke", issuerUrl).href
      : undefined,
  };
  const protectedResourceMetadata = {
    resource: resourceServerUrl.href,
    authorization_servers: [oauthMetadata.issuer],
    scopes_supported: config.oauth.scopes,
    resource_name: "DevSpace",
  };
  const protectedResourceMetadataUrl = new URL(
    ".well-known/oauth-protected-resource/mcp",
    issuerUrl,
  ).href;
  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "devspace"],
    resourceMetadataUrl: protectedResourceMetadataUrl,
  });
  const workspaceStore = createWorkspaceStore(config.stateDir);
  const workspaces = new WorkspaceRegistry(config, workspaceStore);
  const reviewCheckpoints = createReviewCheckpointManager();
  const processSessions = new ProcessSessionManager();
  const localAgentProviders = config.subagents
    ? getLocalAgentProviderAvailabilitySnapshot()
    : [];

  if (config.logging.trustProxy) {
    app.set("trust proxy", "loopback");
  }

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    res.locals.requestId = requestId;

    res.on("finish", () => {
      const path = requestPath(req);
      if (!config.logging.requests) return;
      if (!config.logging.assets && path.startsWith("/mcp-app-assets")) return;

      logEvent(config.logging, "info", "http_request", {
        requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
      });
    });

    next();
  });

  // Compatibility aliases for clients that probe the root well-known URLs
  // before following the path-specific MCP resource metadata URL.
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(oauthMetadata);
  });
  app.get("/.well-known/oauth-authorization-server/mcp", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(oauthMetadata);
  });
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(protectedResourceMetadata);
  });
  app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.json(protectedResourceMetadata);
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl,
      baseUrl: issuerUrl,
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "DevSpace",
    }),
  );

  app.options("/mcp-app-assets/{*asset}", (_req, res) => {
    setAssetHeaders(res);
    res.sendStatus(204);
  });

  app.use(
    "/mcp-app-assets",
    express.static(uiBuildDirectory(), {
      immutable: true,
      maxAge: "1y",
      fallthrough: false,
      setHeaders: setAssetHeaders,
    }),
  );

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, name: "devspace" });
  });

  app.all("/mcp", async (req, res) => {
    const requestId = res.locals.requestId as string | undefined;
    const sessionId = req.header("mcp-session-id");
    const initializeRequest = req.method === "POST" && isInitializeRequest(req.body);

    await new Promise<void>((resolve, reject) => {
      bearerAuth(req, res, (error?: unknown) => {
        if (error) reject(error);
        else resolve();
      });
    });
    if (res.headersSent) return;

    if (!req.auth?.resource || !checkResourceAllowed({ requestedResource: req.auth.resource, configuredResource: resourceServerUrl })) {
      logEvent(config.logging, "warn", "auth_denied", {
        requestId,
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      sessionIdPresent: Boolean(sessionId),
      sessionIdPrefix: sessionIdPrefix(sessionId),
      isInitialize: initializeRequest,
    });

    try {
      let transport: Transport | undefined;

      if (sessionId) {
        transport = transports.get(sessionId);
        if (!transport) {
          sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
          return;
        }
      } else if (initializeRequest) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            if (transport) transports.set(newSessionId, transport);
            logEvent(config.logging, "info", "mcp_session_created", {
              requestId,
              sessionIdPrefix: sessionIdPrefix(newSessionId),
              ...requestLogFields(req, config),
            });
          },
        });

        transport.onclose = () => {
          const closedSessionId = transport?.sessionId;
          if (closedSessionId) {
            transports.delete(closedSessionId);
            logEvent(config.logging, "info", "mcp_session_closed", {
              sessionIdPrefix: sessionIdPrefix(closedSessionId),
            });
          }
        };

        const server = createMcpServer(config, workspaces, reviewCheckpoints, processSessions, localAgentProviders);
        await server.connect(transport);
      } else {
        sendJsonRpcError(res, 400, -32000, "No valid MCP session");
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  let closed = false;
  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      if (closed) return;
      closed = true;
      processSessions.shutdown();
      oauthProvider.close();
      workspaceStore.close?.();
    },
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);
  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, close, localAgentProviders } = createServer();
  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `devspace listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log("auth: oauth owner-token flow required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`asset logging: ${config.logging.assets ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy ? "enabled" : "disabled"}`);
    if (config.subagents) {
      console.log(`subagent providers: ${formatLocalAgentProviderAvailabilitySummary(localAgentProviders)}`);
    }
  });

  const shutdown = () => {
    httpServer.close(() => {
      close();
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
