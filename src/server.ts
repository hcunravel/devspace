import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { basename } from "node:path";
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
  registerAppTool as registerExtAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { Request, Response } from "express";
import * as z from "zod/v4";
import { applyPatch } from "./apply-patch.js";
import {
  evaluateClientAccess,
  extractDeclaredClient,
  extractJsonRpcId,
  type ClientAccessConfig,
  type JsonRpcId,
} from "./client-access.js";
import {
  isArtifactDownloadSupportedPlatform,
  registerArtifactTools,
} from "./artifact-tools.js";
import { loadConfig, type ServerConfig, type WidgetMode } from "./config.js";
import { decideImplementationRoute } from "./execution-routing.js";
import {
  createOpenAIIncomingArtifactAdapter,
  type IncomingArtifactAdapter,
} from "./incoming-artifacts.js";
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
import {
  McpSessionRegistry,
  type McpSessionCloseResult,
  type McpSessionReservation,
} from "./mcp-sessions.js";
import { ProcessSessionManager, type ProcessSnapshot } from "./process-sessions.js";
import { openAiConversationScopeId } from "./request-meta.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { formatPathForPrompt } from "./skills.js";
import {
  createOutputPreview,
  outputMetadata,
  outputReceiptText,
} from "./tool-output.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, type LoadedAgentsFile, WorkspaceRegistry } from "./workspaces.js";
import { registerSpeakingTools } from "./speaking-tools.js";
import {
  isLocalAgentProvider,
  summarizeLocalAgentProfile,
  type LocalAgentProvider,
} from "./local-agent-profiles.js";
import {
  assertLocalAgentProviderAvailable,
  formatLocalAgentProviderAvailabilitySummary,
  getLocalAgentProviderAvailabilitySnapshot,
  type LocalAgentProviderAvailability,
} from "./local-agent-availability.js";
import {
  formatAvailableLocalAgentTargets,
  resolveLocalAgentTarget,
} from "./local-agent-targets.js";
import {
  createLocalAgentStore,
  type LocalAgentRecord,
} from "./local-agent-store.js";
import {
  LocalAgentSessionRunner,
  type ScheduledLocalAgentRun,
  type StartLocalAgentSessionInput,
} from "./local-agent-session-runner.js";
import type { LocalAgentExecutionPolicy } from "./local-agent-execution-policy.js";
import { activateSkill } from "./skill-activation.js";
import { assertToolCatalogValid, enabledToolNames, TOOL_NAMES } from "./tool-catalog.js";
import {
  WorkflowControlPlane,
  type CheckpointSummary,
  type PrepareWorkResult,
  type ImplementationRoute,
  type WorkIntent,
  type WorkspaceWritePurpose,
} from "./workflow-control-plane.js";
import {
  ensureWorkflowRun,
  finishWorkflowTask,
} from "./workflow-finalizer.js";
import { WorkflowQuotaBudgetStore } from "./workflow-quota-budget-store.js";
import { WorkflowRunStore } from "./workflow-run-store.js";
import { buildWorkflowRecoveryCapsule } from "./workflow-recovery.js";
import {
  buildControlledDynamicWorkflow,
  type DynamicWorkflowStageKind,
  type DynamicWorkflowStageStatus,
} from "./dynamic-workflow.js";
import { DynamicWorkflowStore } from "./dynamic-workflow-store.js";
import {
  classifyWorkflowError,
  formatStructuredWorkflowError,
  withAutomaticRecovery,
  WorkflowError,
} from "./workflow-errors.js";
import {
  buildSubagentTaskPrompt,
  resolveSubagentTask,
} from "./subagent-workflow.js";
import {
  checkCodexQuota,
  CodexWorkflowBudgetPreflightCache,
  formatCodexWorkflowBudget,
  formatCodexQuotaAssessment,
  type CodexWorkflowBudgetAssessment,
} from "./codex-quota.js";
import { commitAcceptedTask } from "./accepted-commit.js";
import { collectRuntimeDiagnostics } from "./runtime-diagnostics.js";
import {
  buildAcceptancePrompt,
  parseAcceptanceVerdict,
} from "./delegated-acceptance.js";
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
const DEVSPACE_VERSION = JSON.parse(
  readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
) as { version: string };
const serverConfigs = new WeakMap<McpServer, ServerConfig>();
function stripAppMeta<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  const { _meta: _discardedMeta, ...nativeValue } = value as Record<string, unknown>;
  return nativeValue as T;
}

const registerAppTool = ((server: McpServer, name: string, ...rest: unknown[]) => {
  const config = serverConfigs.get(server);
  if (config && !enabledToolNames(config).includes(name)) return undefined;
  if (config && typeof rest.at(-1) === "function") {
    const handler = rest.at(-1) as (...args: unknown[]) => unknown;
    rest[rest.length - 1] = async (...args: unknown[]) => {
      try {
        return boundRegisteredToolResult(
          await handler(...args),
          config.inlineOutputCharacters,
        );
      } catch (error) {
        const structured = classifyWorkflowError(error).toJSON();
        logEvent(config.logging, "warn", "structured_tool_error", {
          tool: name,
          ...structured,
        });
        return boundRegisteredToolResult({
          content: [textBlock(formatStructuredWorkflowError(error))],
          isError: true,
          structuredContent: {
            result: formatStructuredWorkflowError(error),
            error: structured,
          },
        }, config.inlineOutputCharacters);
      }
    };
  }
  if (config?.widgets === "off") {
    const [definition, handler] = rest as [
      Record<string, unknown>,
      (...args: unknown[]) => unknown,
    ];
    return (server.registerTool as (...args: unknown[]) => unknown)(
      name,
      stripAppMeta(definition),
      async (...args: unknown[]) => stripAppMeta(await handler(...args)),
    );
  }
  return (registerExtAppTool as (...args: unknown[]) => unknown)(server, name, ...rest);
}) as typeof registerExtAppTool;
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
  close(): Promise<void>;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function boundRegisteredToolResult(result: unknown, maxCharacters: number): unknown {
  if (!result || typeof result !== "object") return result;
  const response = result as {
    content?: ToolContent[];
    structuredContent?: Record<string, unknown>;
    _meta?: { card?: { payload?: { content?: ToolContent[] }; summary?: Record<string, unknown> } };
  };
  if (!Array.isArray(response.content)) return result;

  const preview = createOutputPreview(contentText(response.content), maxCharacters);
  if (!preview.truncated) return result;

  const nonTextContent = response.content.filter((item) => item.type !== "text");
  const boundedContent: ToolContent[] = [textBlock(preview.text), ...nonTextContent];
  const metadata = outputMetadata(preview);
  const structuredContent =
    response.structuredContent && typeof response.structuredContent.result === "string"
      ? {
          ...response.structuredContent,
          result: preview.text,
          outputReceipt: outputReceiptText(preview),
          ...metadata,
        }
      : response.structuredContent;
  const card = response._meta?.card;
  return {
    ...response,
    content: boundedContent,
    structuredContent,
    _meta: card
      ? {
          ...response._meta,
          card: {
            ...card,
            summary: { ...card.summary, ...metadata },
            payload: card.payload
              ? { ...card.payload, content: boundedContent }
              : card.payload,
          },
        }
      : response._meta,
  };
}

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
  listAllowedRoots: TOOL_NAMES.workspace.listAllowedRoots,
  openWorkspace: TOOL_NAMES.workspace.open,
  read: TOOL_NAMES.direct.read,
  write: TOOL_NAMES.direct.write,
  edit: TOOL_NAMES.direct.edit,
  grep: TOOL_NAMES.direct.grep,
  glob: TOOL_NAMES.direct.glob,
  ls: TOOL_NAMES.direct.ls,
  shell: TOOL_NAMES.direct.shell,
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

type WorkflowRecommendedAction =
  | "confirm_workflow_direction"
  | "continue_discussion"
  | "continue_design"
  | "implement_with_devspace"
  | "run_subagent_task";

function recommendedActionForPreparation(
  preparation: PrepareWorkResult,
  intent: WorkIntent,
): WorkflowRecommendedAction {
  if (preparation.outcome === "ambiguous" || preparation.outcome === "confirmation_required") {
    return "confirm_workflow_direction";
  }
  if (intent === "implement") {
    const route = preparation.context?.session?.implementationRoute;
    return route === "direct" || route === "adaptive"
      ? "implement_with_devspace"
      : "run_subagent_task";
  }
  return intent === "design" ? "continue_design" : "continue_discussion";
}

function preparedWorkspaceInstruction(
  preparation: PrepareWorkResult,
  intent: WorkIntent,
  recommendedAction: WorkflowRecommendedAction,
): string {
  if (recommendedAction === "confirm_workflow_direction") {
    return "Stop before broad inspection or implementation. Ask only for the concise workflow-direction decision returned by preparation; do not infer scope from an unrelated Goal.";
  }
  if (recommendedAction === "run_subagent_task") {
    return "Workflow preparation is complete. Default next action: call run_subagent_task with the returned workSessionId and the matching Codex task. The delegated loop finishes through finish_task automatically after acceptance. Do not implement directly unless the user explicitly requested a small direct edit, no Codex task exists, or quota preflight blocks delegation.";
  }
  if (recommendedAction === "implement_with_devspace") {
    return "The user assigned this task to DevSpace. Inspect the minimum relevant evidence and judge whether the direct edit/write/bash tools can complete and verify the bounded task. If yes, implement directly, then call finish_task with the Writer Session and concrete verification evidence. If an unsupported capability, material context limit, or unsafe boundary makes completion unreliable, use run_subagent_task as the authorized Codex fallback. Do not delegate merely because Codex is available.";
  }
  if (recommendedAction === "continue_design") {
    return "Workflow preparation is complete without a Writer. Continue the requested design using only the relevant project evidence.";
  }
  return preparation.context
    ? "Continue the discussion using the matched workflow only as context; do not acquire a Writer or modify files."
    : "Continue the discussion without creating or inferring a durable workflow.";
}

function serverInstructions(config: ServerConfig): string {
  const artifactInstruction = config.artifactsEnabled && isArtifactDownloadSupportedPlatform()
    ? " When the user supplies or generates a file that is not present on the DevSpace host, use download_artifact with its native file value, the existing workspace ID, and a suitable relative destination path. The tool refuses overwrite, traversal, and unsafe parent paths. Never put signed URLs, native file objects, base64 content, or invented host paths in shell commands or logs."
    : "";
  const rootDiscovery = `When the user has not identified the exact local project directory, call ${toolNames.listAllowedRoots} before ${toolNames.openWorkspace}; choose only a listed root or a directory under it and never guess a filesystem path. `;

  if (config.readOnlyLab) {
    return unifiedWorkspaceInstruction(config);
  }

  if (config.toolMode === "codex" && !config.readOnlyLab) {
    return `Use DevSpace as a zero-ceremony local coding workspace. ${rootDiscovery}Call ${toolNames.openWorkspace} once per folder with the current request and intent, then reuse its workspaceId. open_workspace prepares workflow routing before returning; call prepare_work separately only if the request changes. Keep Product Line, Task, Session, and Skill details internal unless clarification is required. Use ${toolNames.read} for reads, apply_patch for file changes, and exec_command for checks. Follow applicable project instructions.${artifactInstruction}`;
  }

  const inspection = config.toolMode !== "full"
    ? `In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use ${toolNames.shell} with command-line tools such as grep, rg, find, ls, and tree for search and directory inspection. `
    : `Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. `;

  const skills = config.skillsEnabled
    ? "Skills are optional internal execution knowledge. Load one silently only when the process materially affects safety or quality, or when the user explicitly names it; never require the user to choose a Skill. "
    : "";

  const agentsMd = `Follow instructions returned by ${toolNames.openWorkspace}. Path-aware tools return newly encountered nested AGENTS.md or CLAUDE.md files when entering their directory; follow those instructions before continuing. `;

  const showChanges =
    config.widgets === "changes"
      ? " After creating, editing, or overwriting files, call show_changes once after the related file changes are complete so the user can see the aggregate diff."
      : "";

  const commitPolicy = config.autoCommitAccepted
    ? "A standing commit authorization is active: after a PASS acceptance report, commit exactly its accepted files without asking again. Never push."
    : "After PASS acceptance, preview the narrow commit and obtain explicit user confirmation before committing. Never push.";

  return `Use DevSpace as a zero-ceremony local coding workspace. ${rootDiscovery}Call ${toolNames.openWorkspace} once per project folder or worktree with the current request and intent, then reuse its workspaceId. open_workspace prepares workflow routing before returning; call prepare_work separately only if the request changes. When the user says the task is completely assigned to DevSpace, assess whether direct DevSpace tools can reliably complete and verify it; work directly when they can and use Codex only as the fallback when they cannot. Automatically resume a unique matching Task; ask only for genuine ambiguity, a new Product Line, high-risk action, or long-term route change. Keep internal IDs, workflow entities, and Skills out of the user-facing response. Every managed implementation must end through finish_task with concrete checks and evidence; it owns acceptance reporting, exact-file commit policy, and Task closure. After an interruption, stale chat, or workflow error, call get_recovery_capsule instead of broadly rescanning the workspace. Checkpoint meaningful Writer progress and hand off remaining work before the final response without asking the user to operate the lifecycle. ${agentsMd}${skills}${inspection}Prefer ${toolNames.edit} for targeted modifications, ${toolNames.write} only for new files or complete rewrites, and ${toolNames.shell} for checks. Do not modify files with ${toolNames.shell}. ${commitPolicy}${artifactInstruction}${showChanges}`;
}

function implementationRoutingDecision(
  config: ServerConfig,
  request: string,
  intent: WorkIntent,
  requestedRoute?: ImplementationRoute,
) {
  return decideImplementationRoute({
    request,
    intent,
    requestedRoute,
    directToolsEnabled: directWorkspaceToolsEnabled(config),
    readOnlyLab: config.readOnlyLab,
  });
}
function resultOutputSchema(extra: z.ZodRawShape = {}): z.ZodRawShape {
  return {
    result: z
      .string()
      .describe(
        "Model-readable result text for follow-up reasoning and plain MCP hosts.",
      ),
    outputReceipt: z.string().optional(),
    outputCharacters: z.number().int().nonnegative().optional(),
    outputLines: z.number().int().nonnegative().optional(),
    inlineOutputCharacters: z.number().int().nonnegative().optional(),
    inlineOutputTruncated: z.boolean().optional(),
    omittedOutputCharacters: z.number().int().nonnegative().optional(),
    error: z.object({
      code: z.string(),
      message: z.string(),
      retryable: z.boolean(),
      recoveryAction: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }).optional(),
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
  supportedExecutionPolicies: z.array(z.string()),
});

const workspaceLocalAgentOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  executionPolicy: z.string(),
  providerAvailable: z.boolean().optional(),
  providerUnavailableReason: z.string().optional(),
});

const workspaceCapabilitiesOutputSchema = z.object({
  primaryEntryPoint: z.literal("devspace-lab"),
  directTools: z.array(z.string()),
  applicationTools: z.array(z.string()),
  workflowTools: z.array(z.string()),
  executionModes: z.array(z.object({
    name: z.string(),
    access: z.string(),
    summary: z.string(),
  })),
  delegation: z.object({
    tools: z.array(z.string()),
    providersEnabled: z.boolean(),
    explicitOnly: z.literal(false),
    automatic: z.literal(true),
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
  id: JsonRpcId = null,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id,
  });
}

function containsJsonRpcMethod(body: unknown, method: string): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((message) =>
    typeof message === "object"
    && message !== null
    && "method" in message
    && (message as { method?: unknown }).method === method
  );
}

export function handleClientAccessInitialize(
  res: Response,
  body: unknown,
  config: ClientAccessConfig,
) {
  const declaredClient = extractDeclaredClient(body);
  const clientAccess = evaluateClientAccess(config, declaredClient);
  if (!clientAccess.allowed) {
    sendJsonRpcError(
      res,
      403,
      -32003,
      "MCP client not allowed",
      extractJsonRpcId(body),
    );
  }
  return { declaredClient, clientAccess };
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
  executionPolicy: string;
  providerAvailable?: boolean;
  providerUnavailableReason?: string;
}): string {
  const model = agent.model ? `, model ${agent.model}` : "";
  const thinking = agent.thinking ? `, thinking ${agent.thinking}` : "";
  const access = `, access ${agent.executionPolicy}`;
  const availability = agent.providerAvailable === false
    ? `, unavailable: ${agent.providerUnavailableReason ?? "provider unavailable"}`
    : "";
  return `${agent.name} (${agent.provider}${model}${thinking}${access}${availability})`;
}

function formatUnavailableAgentProvider(provider: LocalAgentProviderAvailability): string {
  return `${provider.name} (${provider.reason ?? "unavailable"})`;
}

function formatLocalAgentLine(agent: Pick<
  LocalAgentRecord,
  "id" | "status" | "profileName" | "provider" | "model" | "acceptedModel" | "observedProvider" | "observedModel" | "usage" | "thinking" | "executionPolicy"
>): string {
  const model = agent.acceptedModel ?? agent.model;
  const accepted = model ? ` accepted=${model}` : "";
  const observed = agent.observedModel
    ? ` observed=${agent.observedProvider ?? agent.provider}/${agent.observedModel}`
    : agent.status === "idle" ? ` observed=${agent.observedProvider ?? agent.provider}/unreported` : "";
  const usage = agent.usage ? ` tokens=${agent.usage.totalTokens}` : "";
  const thinking = agent.thinking ? ` thinking=${agent.thinking}` : "";
  return `${agent.id} ${agent.status} ${agent.profileName} ${agent.provider}${accepted}${observed}${thinking}${usage} access=${agent.executionPolicy}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tryParseStructuredOutput(value: string | undefined): unknown | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function executeDelegatedWorkflow(input: {
  config: ServerConfig;
  runner: LocalAgentSessionRunner;
  bootId: string;
  workspaceId: string;
  workspaceRoot: string;
  workSessionId?: string;
  taskRelativePath: string;
  taskContent: string;
  workflowTaskId?: string;
  workflowRunId?: string;
  quotaBudget?: CodexWorkflowBudgetAssessment;
  implementation: ScheduledLocalAgentRun;
  autoAccept: boolean;
  maxRepairAttempts: number;
}): Promise<void> {
  updateDynamicWorkflowStage(
    input.config,
    input.workflowRunId,
    "inspect",
    "completed",
    "devspace",
    ["Managed workspace preparation completed."],
  );
  updateDynamicWorkflowStage(
    input.config,
    input.workflowRunId,
    "implement",
    "running",
    "codex",
  );
  let implementation: LocalAgentRecord;
  try {
    implementation = await input.runner.execute({
      agentId: input.implementation.agentId,
      runId: input.implementation.runId,
      prompt: input.implementation.prompt,
      schedulerKind: "in_process",
      schedulerHandle: input.bootId,
      schema: input.implementation.schema,
    });
  } catch (error) {
    updateDynamicWorkflowStage(
      input.config,
      input.workflowRunId,
      "implement",
      "failed",
      "codex",
      [classifyWorkflowError(error).code],
    );
    throw error;
  }
  updateDynamicWorkflowStage(
    input.config,
    input.workflowRunId,
    "implement",
    implementation.error || implementation.status === "stopped" ? "failed" : "completed",
    "codex",
    [implementation.status],
  );
  appendWorkflowRunEvent(input.config, input.workflowRunId, "implementation_finished", {
    status: implementation.status,
    error: Boolean(implementation.error),
  });
  if (implementation.status === "stopped") return;
  if (!input.autoAccept) return;

  updateDynamicWorkflowStage(input.config, input.workflowRunId, "verify", "running", "codex");
  updateDynamicWorkflowStage(
    input.config,
    input.workflowRunId,
    "verify",
    implementation.error ? "failed" : "completed",
    "codex",
    ["Implementation agent completed task-scoped verification."],
  );
  let acceptanceResponse = implementation.error
    ? `Implementation failed before acceptance: ${implementation.error}\nACCEPTANCE: FAIL`
    : "";
  let verdict = parseAcceptanceVerdict(acceptanceResponse);
  let repairAttempts = 0;

  while (!implementation.error) {
    updateDynamicWorkflowStage(input.config, input.workflowRunId, "accept", "running", "codex");
    const acceptanceModel = input.quotaBudget?.budget.acceptance.model ?? "gpt-5.6-terra";
    const acceptanceThinking = input.quotaBudget?.budget.acceptance.thinking ?? "high";
    const quota = await checkCodexQuota({
      taskContent: `Independent acceptance pass for ${input.taskRelativePath}`,
      model: acceptanceModel,
      thinking: acceptanceThinking,
    });
    if (quota.verdict === "BLOCKED" || quota.verdict === "UNAVAILABLE") {
      acceptanceResponse = `${formatCodexQuotaAssessment(quota)}\nAcceptance agent was not started.\nACCEPTANCE: FAIL`;
      verdict = "FAIL";
      updateDynamicWorkflowStage(
        input.config,
        input.workflowRunId,
        "accept",
        "failed",
        "codex",
        [quota.verdict],
      );
      break;
    }

    let acceptance: LocalAgentRecord;
    let acceptanceRecoveries: string[] = [];
    try {
      appendWorkflowRunEvent(input.config, input.workflowRunId, "acceptance_started", {
        model: acceptanceModel,
        thinking: acceptanceThinking,
        repairAttempt: repairAttempts,
      });
      const recovered = await withAutomaticRecovery(() => runInlineAgent(
        input.runner,
        input.bootId,
        {
          workspaceId: input.workspaceId,
          workspaceRoot: input.workspaceRoot,
          target: "codex-qa-tester",
          prompt: buildAcceptancePrompt({
            taskRelativePath: input.taskRelativePath,
            implementationResponse: implementation.latestResponse,
          }),
          model: acceptanceModel,
          thinking: acceptanceThinking,
          executionPolicy: "read_only",
          parentAgentId: input.implementation.agentId,
          purpose: "acceptance",
          workflowRunId: input.workflowRunId,
        },
      ), {
        maxRetries: 1,
        onRetry(error, attempt) {
          appendWorkflowRunEvent(input.config, input.workflowRunId, "auto_recovery", {
            stage: "acceptance",
            attempt,
            code: error.code,
            recoveryAction: error.recoveryAction,
          });
          logEvent(input.config.logging, "warn", "workflow_auto_recovery", {
            stage: "acceptance",
            attempt,
            ...error,
          });
        },
      });
      acceptance = recovered.value;
      acceptanceRecoveries = recovered.recoveries.map(
        (error) => `${error.code} -> ${error.recoveryAction}`,
      );
    } catch (error) {
      acceptanceResponse = `${formatStructuredWorkflowError(error)}\nAcceptance agent was not recovered.\nACCEPTANCE: FAIL`;
      verdict = "FAIL";
      updateDynamicWorkflowStage(
        input.config,
        input.workflowRunId,
        "accept",
        "failed",
        "codex",
        [classifyWorkflowError(error).code],
      );
      break;
    }
    acceptanceResponse = acceptance.latestResponse ?? acceptance.error ?? "Acceptance agent returned no result.";
    if (acceptanceRecoveries.length > 0) {
      acceptanceResponse += `\n\nAutomatic recovery: ${acceptanceRecoveries.join(", ")}`;
    }
    verdict = acceptance.error ? "FAIL" : parseAcceptanceVerdict(acceptanceResponse);
    appendWorkflowRunEvent(input.config, input.workflowRunId, "acceptance_finished", {
      verdict,
      repairAttempt: repairAttempts,
      error: Boolean(acceptance.error),
    });
    updateDynamicWorkflowStage(
      input.config,
      input.workflowRunId,
      "accept",
      verdict === "PASS" ? "completed" : "failed",
      "codex",
      [verdict],
    );
    if (verdict === "PASS" || repairAttempts >= input.maxRepairAttempts) break;

    const repairQuota = await checkCodexQuota({
      taskContent: `${input.taskContent}\nRepair acceptance findings:\n${acceptanceResponse.slice(-4_000)}`,
      model: implementation.model,
      thinking: implementation.thinking,
    });
    if (repairQuota.verdict === "BLOCKED" || repairQuota.verdict === "UNAVAILABLE") {
      acceptanceResponse += `\n\nRepair was not started.\n${formatCodexQuotaAssessment(repairQuota)}`;
      break;
    }

    repairAttempts += 1;
    try {
      updateDynamicWorkflowStage(
        input.config,
        input.workflowRunId,
        "repair",
        "running",
        "codex",
      );
      appendWorkflowRunEvent(input.config, input.workflowRunId, "repair_started", {
        attempt: repairAttempts,
        model: implementation.model,
        thinking: implementation.thinking,
      });
      implementation = await runInlineAgent(input.runner, input.bootId, {
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
        target: implementation.id,
        prompt: [
          `Repair the failed acceptance for ${input.taskRelativePath}.`,
          "Stay within the original task scope. Re-run focused verification.",
          acceptanceResponse,
        ].join("\n\n"),
        executionPolicy: "workspace_write",
        purpose: "repair",
        workflowRunId: input.workflowRunId,
      });
      appendWorkflowRunEvent(input.config, input.workflowRunId, "repair_finished", {
        attempt: repairAttempts,
        status: implementation.status,
        error: Boolean(implementation.error),
      });
      updateDynamicWorkflowStage(
        input.config,
        input.workflowRunId,
        "repair",
        implementation.error ? "failed" : "completed",
        "codex",
        [implementation.status],
      );
    } catch (error) {
      acceptanceResponse = `Repair agent failed to start: ${errorMessage(error)}\nACCEPTANCE: FAIL`;
      verdict = "FAIL";
      updateDynamicWorkflowStage(
        input.config,
        input.workflowRunId,
        "repair",
        "failed",
        "codex",
        [classifyWorkflowError(error).code],
      );
      break;
    }
    if (implementation.error) {
      acceptanceResponse = `Repair failed: ${implementation.error}\nACCEPTANCE: FAIL`;
      verdict = "FAIL";
      break;
    }
  }

  let finished: Awaited<ReturnType<typeof finishWorkflowTask>> | undefined;
  let finishError: string | undefined;
  try {
    if (!input.workSessionId) {
      throw new Error("Automated delegated acceptance requires a managed Writer Session.");
    }
    updateDynamicWorkflowStage(
      input.config,
      input.workflowRunId,
      "finalize",
      "running",
      "system",
    );
    finished = await finishWorkflowTask({
      stateDir: input.config.stateDir,
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      workSessionId: input.workSessionId,
      source: input.taskRelativePath,
      verdict,
      summary: verdict === "PASS"
        ? `Independent acceptance passed after ${repairAttempts} repair attempt(s).`
        : `Independent acceptance failed after ${repairAttempts} repair attempt(s).`,
      checks: ["Independent codex-qa-tester inspection", "Task-scoped Git change attribution"],
      issues: verdict === "FAIL" ? [acceptanceResponse.slice(-6_000)] : [],
      evidence: verdict === "PASS" ? [acceptanceResponse.slice(-6_000)] : [],
      nextSteps: verdict === "FAIL"
        ? ["Review the acceptance findings before resuming the Task."]
        : ["The accepted commit closes the Task; push remains manual."],
      actualRoute: "delegated",
      commitMessage: `chore: accept ${input.taskRelativePath.split("/").at(-1)?.replace(/\.md$/, "") ?? "task"}`.slice(0, 200),
      autoCommitAccepted: input.config.autoCommitAccepted,
    });
    updateDynamicWorkflowStage(
      input.config,
      input.workflowRunId,
      "finalize",
      finished.taskCompleted ? "completed" : "failed",
      "system",
      [finished.run.status],
    );
  } catch (error) {
    finishError = errorMessage(error);
    acceptanceResponse += `\n\nWorkflow finalization failed: ${finishError}`;
    updateDynamicWorkflowStage(
      input.config,
      input.workflowRunId,
      "finalize",
      "failed",
      "system",
      [classifyWorkflowError(error).code],
    );
  }

  const finalVerdict = finished?.verdict ?? "FAIL";
  const reportPath = finished?.reportPath;
  const changedFiles = finished?.changedFiles ?? [];
  const commitResult = finished?.commit?.committed
    ? `Accepted task committed: ${finished.commit.commit} | ${finished.commit.files.join(", ")}`
    : finished?.commit
      ? `Commit preview ready: ${finished.commit.files.join(", ")} | ${finished.commit.message}`
      : finishError
        ? `Workflow finalization failed: ${finishError}`
        : "No commit was created.";
  const store = createLocalAgentStore(input.config);
  try {
    const current = store.get(input.implementation.agentId);
    if (current) {
      store.update(current.id, {
        latestResponse: [
          current.latestResponse,
          "",
          `Automated acceptance: ${finalVerdict}`,
          reportPath ? `Acceptance report: ${reportPath}` : undefined,
          `Attributed files: ${changedFiles.join(", ") || "none"}`,
          commitResult,
        ].filter((line): line is string => line !== undefined).join("\n"),
      });
    }
  } finally {
    store.close();
  }
  if (input.workflowTaskId && input.quotaBudget) {
    const budgets = new WorkflowQuotaBudgetStore(input.config.stateDir);
    try {
      budgets.setStatus(
        input.workflowTaskId,
        finished?.taskCompleted ? "completed" : "failed",
      );
    } catch (error) {
      logEvent(input.config.logging, "warn", "workflow_quota_budget_status_failed", {
        taskId: input.workflowTaskId,
        error: errorMessage(error),
      });
    } finally {
      budgets.close();
    }
  }
}

async function runInlineAgent(
  runner: LocalAgentSessionRunner,
  bootId: string,
  input: StartLocalAgentSessionInput,
): Promise<LocalAgentRecord> {
  let scheduled: ScheduledLocalAgentRun | undefined;
  await runner.start(input, {
    kind: "in_process",
    schedule(run) { scheduled = run; },
  });
  if (!scheduled) throw new Error("Local agent scheduler did not return a run.");
  return runner.execute({
    agentId: scheduled.agentId,
    runId: scheduled.runId,
    prompt: scheduled.prompt,
    schema: scheduled.schema,
    schedulerKind: "in_process",
    schedulerHandle: bootId,
    throwOnFailure: true,
  });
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

function instructionContent(
  agentsFiles: LoadedAgentsFile[],
  workspaceRoot: string,
): ToolContent[] {
  return agentsFiles.map((file) => textBlock(
    `Loaded project instructions from ${formatAgentsPath(file.path, workspaceRoot)}:\n${file.content}`,
  ));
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
  additionalContent: ToolContent[] = [],
) {
  const result = processResult(snapshot);
  const content = [textBlock(result), ...additionalContent];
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
    TOOL_NAMES.direct.execCommand,
    {
      title: "Execute command",
      description:
        "Run a command inside an open workspace. Returns its result when it exits during the yield window, otherwise returns a sessionId for write_stdin. Use this for file inspection, tests, builds, package scripts, and long-running processes. Call open_workspace first and pass workspaceId.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workSessionId: z.string().optional().describe("Required when a workflow Writer owns this Workspace."),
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
    async ({ workspaceId, workSessionId, cmd, tty, columns, rows, workingDirectory, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      authorizeWorkspaceWrite(config, workspaceId, workSessionId);
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(workspace, workingDirectory);
      const agentsFiles = await workspaces.loadAgentsFilesForPath(workspace, cwd, "directory");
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
      }, instructionContent(agentsFiles, workspace.root));
    },
  );

  registerAppTool(
    server,
    TOOL_NAMES.direct.writeStdin,
    {
      title: "Write to process",
      description:
        "Poll or write characters to a process returned by exec_command. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        workSessionId: z.string().optional().describe("Required when a workflow Writer owns this Workspace."),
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
    async ({ workspaceId, workSessionId, sessionId, chars, columns, rows, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      authorizeWorkspaceWrite(config, workspaceId, workSessionId);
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

function registerWorkflowControlPlaneTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
): void {
  const readMeta = { ...toolWidgetDescriptorMeta(config, "read"), annotations: { readOnlyHint: true } };
  const writeMeta = { ...toolWidgetDescriptorMeta(config, "workspace"), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } };
  const outputSchema = resultOutputSchema({ data: z.unknown() });
  const checkpointFields = {
    completed: z.array(z.string()).optional(), decisions: z.array(z.string()).optional(), remaining: z.array(z.string()).optional(),
    risks: z.array(z.string()).optional(), blockers: z.array(z.string()).optional(), nextStep: z.string().optional(),
  };

  registerAppTool(server, TOOL_NAMES.workflow.prepareWork, {
    title: "Prepare work",
    description: "Re-route an already-open workspace when the user's request changes. Silently match or resume the unique unfinished Task, create a draft under an existing active Product Line, or return a concise ambiguity/new-direction confirmation. Initial routing happens automatically inside open_workspace. Do not expose internal IDs unless troubleshooting or the user asks.",
    inputSchema: {
      workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      request: z.string().min(1).describe("The user's natural-language request, without rewriting it as a procedural workflow."),
      intent: z.enum(["discuss", "design", "implement"]).describe("Discuss never creates a Task; design may save a draft without a Writer; implement may create or resume a Task and acquire the Writer."),
      result: z.string().optional().describe("Concise user-visible result when it is clearer than the raw request."),
      boundaries: z.array(z.string()).default([]).describe("Only the one or two constraints that prevent real problems."),
      verification: z.array(z.string()).default([]).describe("Observable final checks that establish engineering completion."),
      implementationRoute: z.enum(["delegated", "direct", "adaptive"]).optional().describe("Optional explicit route override. Omit it for natural-language routing; adaptive allows DevSpace-first work with Codex fallback."),
    },
    outputSchema, ...writeMeta,
  }, async ({ workspaceId, ...input }) => {
    const workspace = workspaces.getWorkspace(workspaceId);
    const routing = implementationRoutingDecision(config, input.request, input.intent, input.implementationRoute);
    const preparation = withWorkflowControlPlane(config, (control) => control.prepareWork({
      workspaceId,
      workspaceRoot: workspace.root,
      ...input,
      implementationRoute: routing.route,
    }));
    await ensureRunForPreparation(config, preparation, {
      intent: input.intent,
      taskContent: input.request,
    });
    return controlResponse(preparation);
  });

  registerAppTool(server, TOOL_NAMES.workflow.listProductLines, {
    title: "List product lines", description: "List durable Product Lines managed by DevSpace.", inputSchema: {}, outputSchema, ...readMeta,
  }, async () => controlResponse(withWorkflowControlPlane(config, (control) => control.listProductLines())));

  registerAppTool(server, TOOL_NAMES.workflow.createProductLine, {
    title: "Create product line", description: "Explicitly create a Product Line and optionally bind its default workspace.",
    inputSchema: { slug: z.string().min(1), name: z.string().min(1), description: z.string().optional(), workspaceId: z.string().optional() }, outputSchema, ...writeMeta,
  }, async ({ slug, name, description, workspaceId }) => {
    const workspace = workspaceId ? workspaces.getWorkspace(workspaceId) : undefined;
    return controlResponse(withWorkflowControlPlane(config, (control) => control.createProductLine({ slug, name, description, workspaceId, workspaceRoot: workspace?.root })));
  });

  registerAppTool(server, TOOL_NAMES.workflow.openProductLine, {
    title: "Open product line", description: "Read a Product Line with its active Goal, Milestone, and shared Plan.",
    inputSchema: { productLine: z.string().min(1) }, outputSchema, ...readMeta,
  }, async ({ productLine }) => controlResponse(withWorkflowControlPlane(config, (control) => control.openProductLine(productLine))));

  registerAppTool(server, TOOL_NAMES.workflow.listGoals, {
    title: "List goals", description: "List current and historical Goals for a Product Line.",
    inputSchema: { productLineId: z.string().min(1) }, outputSchema, ...readMeta,
  }, async ({ productLineId }) => controlResponse(withWorkflowControlPlane(config, (control) => control.listGoals(productLineId))));

  registerAppTool(server, TOOL_NAMES.workflow.createMilestone, {
    title: "Create milestone", description: "Create a user-visible Milestone under a Product Line Goal.",
    inputSchema: { productLineId: z.string(), goalId: z.string(), title: z.string().min(1), outcome: z.string().min(1), acceptanceCriteria: z.array(z.string()).default([]), status: z.enum(["draft", "active", "blocked", "completed", "archived"]).default("draft") },
    outputSchema, ...writeMeta,
  }, async (input) => controlResponse(withWorkflowControlPlane(config, (control) => control.createMilestone(input))));

  registerAppTool(server, TOOL_NAMES.workflow.listMilestones, {
    title: "List milestones", description: "List Milestones for a Product Line.", inputSchema: { productLineId: z.string() }, outputSchema, ...readMeta,
  }, async ({ productLineId }) => controlResponse(withWorkflowControlPlane(config, (control) => control.listMilestones(productLineId))));

  registerAppTool(server, TOOL_NAMES.workflow.activateMilestone, {
    title: "Activate milestone", description: "Make one Milestone active and archive the previously active Milestone using CAS.",
    inputSchema: { milestoneId: z.string(), expectedRevision: z.number().int().positive() }, outputSchema, ...writeMeta,
  }, async ({ milestoneId, expectedRevision }) => controlResponse(withWorkflowControlPlane(config, (control) => control.activateMilestone(milestoneId, expectedRevision))));

  registerAppTool(server, TOOL_NAMES.workflow.createTask, {
    title: "Create task", description: "Create an independently resumable Task under a shared Plan.",
    inputSchema: { planId: z.string(), title: z.string().min(1), scope: z.array(z.string()).default([]), planStepIds: z.array(z.string()).default([]) }, outputSchema, ...writeMeta,
  }, async (input) => controlResponse(withWorkflowControlPlane(config, (control) => control.createTask(input))));

  registerAppTool(server, TOOL_NAMES.workflow.listTasks, {
    title: "List tasks", description: "List Tasks under a shared Plan.", inputSchema: { planId: z.string() }, outputSchema, ...readMeta,
  }, async ({ planId }) => controlResponse(withWorkflowControlPlane(config, (control) => control.listTasks(planId))));

  registerAppTool(server, TOOL_NAMES.workflow.updateTask, {
    title: "Update task", description: "Update Task lifecycle state using revision CAS.",
    inputSchema: { taskId: z.string(), expectedRevision: z.number().int().positive(), status: z.enum(["queued", "active", "blocked", "completed", "archived"]) }, outputSchema, ...writeMeta,
  }, async ({ taskId, expectedRevision, status }) => controlResponse(withWorkflowControlPlane(config, (control) => control.updateTaskStatus(taskId, expectedRevision, status))));

  registerAppTool(server, TOOL_NAMES.workflow.startWorkSession, {
    title: "Start work session", description: "Bind a ChatGPT work window to a Task and Workspace. A Task permits one active Writer Session.",
    inputSchema: { taskId: z.string(), workspaceId: z.string(), mode: z.enum(["read_only", "writer"]).default("writer") }, outputSchema, ...writeMeta,
  }, async ({ taskId, workspaceId, mode }) => {
    const workspace = workspaces.getWorkspace(workspaceId);
    const session = withWorkflowControlPlane(
      config,
      (control) => control.startWorkSession({ taskId, workspaceId, workspaceRoot: workspace.root, mode }),
    );
    if (session.mode === "writer") {
      const run = await ensureWorkflowRun({ stateDir: config.stateDir, session });
      const context = withWorkflowControlPlane(
        config,
        (control) => control.getSessionContext(session.id),
      );
      ensureDynamicWorkflowPlan(config, {
        runId: run.id,
        intent: "implement",
        route: session.implementationRoute,
        taskContent: context.task.title,
      });
    }
    return controlResponse(session);
  });

  registerAppTool(server, TOOL_NAMES.workflow.resumeTask, {
    title: "Resume task", description: "Create a new Writer Session for a handed-off Task and return its deterministic recovery packet.",
    inputSchema: { taskId: z.string(), workspaceId: z.string() }, outputSchema, ...writeMeta,
  }, async ({ taskId, workspaceId }) => {
    const workspace = workspaces.getWorkspace(workspaceId);
    const context = withWorkflowControlPlane(
      config,
      (control) => control.resumeTask({ taskId, workspaceId, workspaceRoot: workspace.root }),
    );
    const run = await ensureWorkflowRun({ stateDir: config.stateDir, session: context.session });
    ensureDynamicWorkflowPlan(config, {
      runId: run.id,
      intent: "implement",
      route: context.session.implementationRoute,
      taskContent: context.task.title,
    });
    return controlResponse(context);
  });

  registerAppTool(server, TOOL_NAMES.workflow.showWorkSession, {
    title: "Show work session", description: "Read the Product Line, Goal, Milestone, Plan, Task, Session, and latest Checkpoint recovery context.",
    inputSchema: { workSessionId: z.string() }, outputSchema, ...readMeta,
  }, async ({ workSessionId }) => controlResponse(withWorkflowControlPlane(config, (control) => control.getSessionContext(workSessionId))));

  registerAppTool(server, TOOL_NAMES.workflow.showRunTimeline, {
    title: "Show run timeline",
    description:
      "Show the concise, ordered execution timeline for a managed Workflow Run. Entries contain safe stage metadata and summaries, not prompts or file contents.",
    inputSchema: {
      workSessionId: z.string().describe("Workflow Writer Session whose Run timeline should be shown."),
    },
    outputSchema: resultOutputSchema({
      runId: z.string().optional(),
      runStatus: z.string().optional(),
      timeline: z.array(z.object({
        sequence: z.number().int().positive(),
        at: z.string(),
        kind: z.string(),
        summary: z.string(),
      })),
    }),
    ...readMeta,
  }, async ({ workSessionId }) => {
    const capsule = await buildWorkflowRecoveryCapsule({
      stateDir: config.stateDir,
      workSessionId,
    });
    const result = capsule.timeline.length > 0
      ? capsule.timeline.map(
          (entry) => `${entry.sequence}. ${entry.at} | ${entry.summary}`,
        ).join("\n")
      : "No Workflow Run timeline exists for this Session.";
    return {
      content: [textBlock(result)],
      structuredContent: {
        result,
        runId: capsule.run?.id,
        runStatus: capsule.run?.status,
        timeline: capsule.timeline,
      },
    };
  });

  registerAppTool(server, TOOL_NAMES.workflow.getRecoveryCapsule, {
    title: "Get recovery capsule",
    description:
      "Build a deterministic recovery packet after a stale chat, interruption, or workflow failure. Returns lineage, Writer health, Run state, quota budget, attributed workspace changes, safe timeline, and one recommended next action.",
    inputSchema: {
      workSessionId: z.string().describe("Workflow Writer Session to recover."),
    },
    outputSchema: resultOutputSchema({
      capsule: z.unknown(),
    }),
    ...readMeta,
  }, async ({ workSessionId }) => {
    const capsule = await buildWorkflowRecoveryCapsule({
      stateDir: config.stateDir,
      workSessionId,
    });
    const result = [
      `Task: ${capsule.task.title} (${capsule.task.status})`,
      `Session: ${capsule.session.status}, writerLeaseLive=${capsule.session.writerLeaseLive}`,
      capsule.run ? `Run: ${capsule.run.id} (${capsule.run.status})` : "Run: none",
      capsule.quota ? `Quota: ${capsule.quota.verdict}, ${capsule.quota.fullReserve}` : "Quota: none",
      capsule.dynamicWorkflow
        ? `Dynamic workflow: ${capsule.dynamicWorkflow.status}, current=${capsule.dynamicWorkflow.currentStage ?? "none"}`
        : "Dynamic workflow: none",
      `Attributed files: ${capsule.workspace.changedFiles.join(", ") || "none"}`,
      `Next: ${capsule.nextAction.action} - ${capsule.nextAction.reason}`,
    ].join("\n");
    return {
      content: [textBlock(result)],
      structuredContent: { result, capsule },
    };
  });

  registerAppTool(server, TOOL_NAMES.workflow.showDynamicWorkflow, {
    title: "Show dynamic workflow",
    description:
      "Show the policy-bounded stage plan for a managed Workflow Run, including allowed executors, attempt limits, stage status, and immutable safety constraints.",
    inputSchema: {
      workSessionId: z.string().describe("Workflow Writer Session whose controlled stage plan should be shown."),
    },
    outputSchema: resultOutputSchema({
      runId: z.string(),
      revision: z.number().int().positive(),
      workflow: z.unknown(),
    }),
    ...readMeta,
  }, async ({ workSessionId }) => {
    const context = withWorkflowControlPlane(
      config,
      (control) => control.getSessionContext(workSessionId),
    );
    const runs = new WorkflowRunStore(config.stateDir);
    let runId: string;
    try {
      const run = runs.getByWorkSession(context.session.id);
      if (!run) throw new Error("No Workflow Run exists for this Session.");
      runId = run.id;
    } finally {
      runs.close();
    }
    const workflows = new DynamicWorkflowStore(config.stateDir);
    try {
      const stored = workflows.get(runId);
      if (!stored) throw new Error("No Dynamic Workflow exists for this Run.");
      const result = [
        `Dynamic Workflow: ${stored.workflow.status} revision=${stored.revision}`,
        ...stored.workflow.stages.map((stage) =>
          `${stage.kind}: ${stage.status} | preferred=${stage.preferredExecutor} | allowed=${stage.allowedExecutors.join(",") || "none"} | attempts=${stage.attempts}/${stage.maxAttempts}`
        ),
        "Policy: acceptance required; exact-file commit required; push disabled; permission escalation disabled.",
      ].join("\n");
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          runId,
          revision: stored.revision,
          workflow: stored.workflow,
        },
      };
    } finally {
      workflows.close();
    }
  });

  registerAppTool(server, TOOL_NAMES.workflow.finishTask, {
    title: "Finish task",
    description:
      "Finish a managed direct DevSpace implementation through the authoritative Workflow Run. It attributes files from the preparation baseline, writes the acceptance report, applies the standing PASS-gated commit policy, and closes the Task only after a successful commit. FAIL or NEEDS_FIX records a checkpoint without committing or closing the Writer.",
    inputSchema: {
      workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
      workSessionId: z.string().describe("Active Writer Session returned by open_workspace or prepare_work."),
      verdict: z.enum(["PASS", "FAIL", "NEEDS_FIX"]),
      summary: z.string().min(1),
      source: z.string().optional().describe("Optional matching Codex task path when this direct work implements an existing task report."),
      checks: z.array(z.string()).default([]).describe("Commands or deterministic checks actually run."),
      issues: z.array(z.string()).default([]),
      evidence: z.array(z.string()).default([]).describe("Concrete outputs or artifacts supporting the verdict."),
      nextSteps: z.array(z.string()).default([]),
      commitMessage: z.string().min(1).max(200).optional(),
    },
    outputSchema: resultOutputSchema({
      verdict: z.enum(["PASS", "FAIL", "NEEDS_FIX"]),
      changedFiles: z.array(z.string()),
      reportPath: z.string(),
      committed: z.boolean(),
      commit: z.string().optional(),
      taskCompleted: z.boolean(),
      runId: z.string(),
      runStatus: z.string(),
    }),
    ...toolWidgetDescriptorMeta(config, "shell"),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, async ({ workspaceId, workSessionId, verdict, summary, source, checks, issues, evidence, nextSteps, commitMessage }) => {
    const startedAt = performance.now();
    const workspace = workspaces.getWorkspace(workspaceId);
    if (verdict === "PASS" && checks.length === 0) {
      throw new WorkflowError({
        code: "ACCEPTANCE_FAILED",
        message: "A PASS finish_task verdict requires at least one concrete verification check.",
        retryable: false,
        recoveryAction: "REVIEW_ACCEPTANCE",
      });
    }
    const runs = new WorkflowRunStore(config.stateDir);
    let workflowRunId: string;
    try {
      const run = runs.getByWorkSession(workSessionId);
      if (!run) throw new Error("No Workflow Run exists for this Session.");
      workflowRunId = run.id;
    } finally {
      runs.close();
    }
    const workflows = new DynamicWorkflowStore(config.stateDir);
    try {
      const workflow = workflows.get(workflowRunId);
      if (!workflow) throw new Error("No Dynamic Workflow exists for this Run.");
      const stageStatus = (kind: DynamicWorkflowStageKind) =>
        workflow.workflow.stages.find((stage) => stage.kind === kind)?.status;
      if (stageStatus("accept") === "failed") {
        updateDynamicWorkflowStage(config, workflowRunId, "repair", "running", "devspace");
        updateDynamicWorkflowStage(
          config,
          workflowRunId,
          "repair",
          "completed",
          "devspace",
          ["Direct bounded repair completed before renewed acceptance."],
        );
      }
      if (stageStatus("implement") === "pending") {
        updateDynamicWorkflowStage(
          config,
          workflowRunId,
          "inspect",
          "completed",
          "devspace",
          ["Managed workspace preparation completed."],
        );
        updateDynamicWorkflowStage(config, workflowRunId, "implement", "running", "devspace");
        updateDynamicWorkflowStage(
          config,
          workflowRunId,
          "implement",
          "completed",
          "devspace",
          ["Direct implementation reached finish_task."],
        );
      }
    } finally {
      workflows.close();
    }
    updateDynamicWorkflowStage(config, workflowRunId, "verify", "running", "devspace");
    updateDynamicWorkflowStage(
      config,
      workflowRunId,
      "verify",
      "completed",
      "devspace",
      checks,
    );
    updateDynamicWorkflowStage(config, workflowRunId, "accept", "running", "devspace");
    updateDynamicWorkflowStage(config, workflowRunId, "finalize", "running", "system");
    let finished: Awaited<ReturnType<typeof finishWorkflowTask>>;
    try {
      finished = await finishWorkflowTask({
        stateDir: config.stateDir,
        workspaceId,
        workspaceRoot: workspace.root,
        workSessionId,
        verdict,
        summary,
        source,
        checks,
        issues,
        evidence,
        nextSteps,
        actualRoute: "direct",
        commitMessage,
        autoCommitAccepted: config.autoCommitAccepted,
      });
      updateDynamicWorkflowStage(
        config,
        workflowRunId,
        "accept",
        finished.verdict === "PASS" ? "completed" : "failed",
        "devspace",
        [finished.verdict],
      );
      updateDynamicWorkflowStage(
        config,
        workflowRunId,
        "finalize",
        finished.taskCompleted ? "completed" : "failed",
        "system",
        [finished.run.status],
      );
    } catch (error) {
      updateDynamicWorkflowStage(
        config,
        workflowRunId,
        "accept",
        "failed",
        "devspace",
        [classifyWorkflowError(error).code],
      );
      updateDynamicWorkflowStage(
        config,
        workflowRunId,
        "finalize",
        "failed",
        "system",
        [classifyWorkflowError(error).code],
      );
      throw error;
    }
    const result = [
      `Task finish verdict: ${finished.verdict}`,
      `Workflow Run: ${finished.run.id} (${finished.run.status})`,
      `Acceptance: ${finished.reportPath}`,
      `Attributed files: ${finished.changedFiles.join(", ") || "none"}`,
      finished.commit?.committed
        ? `Committed: ${finished.commit.commit}`
        : finished.verdict === "PASS"
          ? "Commit preview ready; Task remains open."
          : "No commit; Writer remains open for repair.",
      `Task completed: ${finished.taskCompleted}`,
      "Push: not performed",
    ].join("\n");
    logToolCall(config, {
      tool: TOOL_NAMES.workflow.finishTask,
      workspaceId,
      path: finished.reportPath,
      success: finished.verdict === "PASS",
      durationMs: Math.round(performance.now() - startedAt),
    });
    return {
      content: [textBlock(result)],
      structuredContent: {
        result,
        verdict: finished.verdict,
        changedFiles: finished.changedFiles,
        reportPath: finished.reportPath,
        committed: finished.commit?.committed ?? false,
        commit: finished.commit?.commit,
        taskCompleted: finished.taskCompleted,
        runId: finished.run.id,
        runStatus: finished.run.status,
      },
    };
  });

  for (const [name, title, reason] of [
    [TOOL_NAMES.workflow.checkpointSession, "Checkpoint session", "checkpoint"],
    [TOOL_NAMES.workflow.handoffSession, "Handoff session", "handoff"],
    [TOOL_NAMES.workflow.closeWorkSession, "Close work session", "close"],
  ] as const) {
    registerAppTool(server, name, {
      title, description: `${title} with a deterministic Git snapshot and a compact handoff summary.`,
      inputSchema: { workSessionId: z.string(), ...checkpointFields }, outputSchema, ...writeMeta,
    }, async ({ workSessionId, ...summary }) => controlResponse(withWorkflowControlPlane(config, (control) => {
      if (reason === "handoff") return control.handoffSession(workSessionId, summary as CheckpointSummary);
      if (reason === "close") return control.closeWorkSession(workSessionId, summary as CheckpointSummary);
      return control.checkpointSession(workSessionId, summary as CheckpointSummary);
    })));
  }
}

function withWorkflowControlPlane<T>(config: ServerConfig, run: (control: WorkflowControlPlane) => T): T {
  const control = new WorkflowControlPlane(config.stateDir);
  try { return run(control); } finally { control.close(); }
}

async function ensureRunForPreparation(
  config: ServerConfig,
  preparation: PrepareWorkResult,
  input?: { intent: WorkIntent; taskContent: string },
): Promise<void> {
  const session = preparation.context?.session;
  if (!session || session.mode !== "writer" || session.status !== "active") return;
  const run = await ensureWorkflowRun({ stateDir: config.stateDir, session });
  ensureDynamicWorkflowPlan(config, {
    runId: run.id,
    intent: input?.intent ?? "implement",
    route: session.implementationRoute,
    taskContent: input?.taskContent ?? preparation.context?.task.title ?? "Managed implementation",
  });
}

function ensureDynamicWorkflowPlan(
  config: ServerConfig,
  input: {
    runId: string;
    intent: WorkIntent;
    route: ImplementationRoute;
    taskContent: string;
    quota?: CodexWorkflowBudgetAssessment;
    allowQuotaRisk?: boolean;
    replan?: boolean;
  },
): void {
  const workflows = new DynamicWorkflowStore(config.stateDir);
  try {
    const workflow = buildControlledDynamicWorkflow({
      intent: input.intent,
      requestedRoute: input.route,
      taskContent: input.taskContent,
      quota: input.quota,
      allowQuotaRisk: input.allowQuotaRisk,
    });
    const existing = workflows.get(input.runId);
    if (existing && input.replan) workflows.replan(input.runId, workflow);
    else if (!existing) workflows.createOrGet(input.runId, workflow);
    else return;
    appendWorkflowRunEvent(config, input.runId, input.replan ? "dynamic_workflow_replanned" : "dynamic_workflow_created", {
      status: workflow.status,
      requestedRoute: workflow.requestedRoute,
      stages: workflow.stages.map((stage) => stage.kind),
    });
  } finally {
    workflows.close();
  }
}

function updateDynamicWorkflowStage(
  config: ServerConfig,
  runId: string | undefined,
  kind: DynamicWorkflowStageKind,
  status: DynamicWorkflowStageStatus,
  executor?: "devspace" | "codex" | "system",
  evidence?: string[],
): void {
  if (!runId) return;
  const workflows = new DynamicWorkflowStore(config.stateDir);
  try {
    workflows.updateStage({ runId, kind, status, executor, evidence });
    appendWorkflowRunEvent(config, runId, "dynamic_stage_changed", {
      stage: kind,
      status,
      executor,
    });
  } finally {
    workflows.close();
  }
}

function appendWorkflowRunEvent(
  config: ServerConfig,
  runId: string | undefined,
  kind: string,
  payload: unknown,
): void {
  if (!runId) return;
  const runs = new WorkflowRunStore(config.stateDir);
  try {
    runs.appendEvent(runId, kind, payload);
  } catch (error) {
    logEvent(config.logging, "warn", "workflow_run_event_failed", {
      runId,
      kind,
      error: errorMessage(error),
    });
  } finally {
    runs.close();
  }
}

function requireWorkspace(workspaces: WorkspaceRegistry, workspaceId: string | undefined) {
  if (!workspaceId) throw new Error("Pass workSessionId/productLineId/milestoneId, or workspaceId for legacy workflow state.");
  return workspaces.getWorkspace(workspaceId);
}

function authorizeWorkspaceWrite(config: ServerConfig, workspaceId: string, workSessionId?: string, purpose: WorkspaceWritePurpose = "direct"): void {
  withWorkflowControlPlane(config, (control) => control.authorizeWorkspaceWrite(workspaceId, workSessionId, purpose));
}

function controlResponse(data: unknown) {
  const result = JSON.stringify(data, null, 2);
  return { content: [textBlock(result)], structuredContent: { result, data } };
}

function initializeLocalAgentRuntime(config: ServerConfig): { bootId: string; runner: LocalAgentSessionRunner } {
  const bootId = randomUUID();
  const runner = new LocalAgentSessionRunner(config);
  runner.recoverInterruptedInProcess(bootId);
  runner.recoverStaleStarting();
  const retentionStore = createLocalAgentStore(config);
  try {
    retentionStore.pruneCompleted({
      olderThan: new Date(Date.now() - config.localAgentRetentionDays * 24 * 60 * 60 * 1_000),
      maxRecords: config.localAgentMaxRecords,
    });
  } finally {
    retentionStore.close();
  }
  return { bootId, runner };
}

export function createMcpServer(
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  localAgentProviders: LocalAgentProviderAvailability[],
  localAgentRuntime?: { bootId: string; runner: LocalAgentSessionRunner },
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[] = [],
): McpServer {
  assertToolCatalogValid();
  const runtime = localAgentRuntime ?? initializeLocalAgentRuntime(config);
  const localAgentBootId = runtime.bootId;
  const localAgentRunner = runtime.runner;
  const quotaPreflights = new CodexWorkflowBudgetPreflightCache();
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
  serverConfigs.set(server, config);

  registerWorkflowControlPlaneTools(server, config, workspaces);
  registerSpeakingTools(server, {
    config,
    workspaces,
    registerTool: registerAppTool,
  });

  if (config.widgets !== "off") {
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
  }

  registerAppTool(
    server,
    toolNames.listAllowedRoots,
    {
      title: "List allowed workspace roots",
      description: "List local directories approved as workspace roots. Use this before open_workspace when the user has not identified the exact project directory.",
      inputSchema: {},
      outputSchema: {
        roots: z.array(z.object({ name: z.string(), path: z.string() })),
      },
      _meta: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const roots = config.allowedRoots.map((path) => ({ name: basename(path) || path, path }));
      const result = `Allowed workspace roots:\n${roots.map((root) => `- ${root.name}: ${root.path}`).join("\n")}`;
      return {
        content: [textBlock(result)],
        structuredContent: { roots },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.openWorkspace,
    {
      title: "Open workspace",
      description:
        "Open and route a local project request as one zero-ceremony operation. Always pass the current user's natural-language request and intent. This tool automatically runs workflow preparation before returning, including DevSpace-first requests with Codex fallback. Follow the returned recommendedAction and reuse the returned workspaceId.",
      inputSchema: {
        path: z
          .string()
          .describe(
            "Absolute path, or a leading-tilde home path such as ~/project, to a local project directory inside an allowed root.",
          ),
        request: z
          .string()
          .min(1)
          .describe("The user's current natural-language request, kept intact rather than rewritten as workflow procedure."),
        intent: z
          .enum(["discuss", "design", "implement"])
          .describe("The current request intent. Use discuss for audits/status/questions, design for planning, and implement when the user says to apply, fix, execute, or start work."),
        result: z.string().optional().describe("Optional concise user-visible result when clearer than the raw request."),
        boundaries: z.array(z.string()).default([]).describe("Only constraints that prevent real scope or safety problems."),
        verification: z.array(z.string()).default([]).describe("Observable checks that establish completion."),
        implementationRoute: z.enum(["delegated", "direct", "adaptive"]).optional().describe("Optional explicit route override. Omit it so natural-language requests can select adaptive DevSpace-first routing."),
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
        agentsFiles: z.array(workspaceAgentsFileOutputSchema).optional(),
        availableAgentsFiles: z.array(workspaceAvailableAgentsFileOutputSchema).optional(),
        skills: z.array(workspaceSkillOutputSchema).optional(),
        agentProviders: z.array(workspaceLocalAgentProviderOutputSchema).optional(),
        agents: z.array(workspaceLocalAgentOutputSchema).optional(),
        capabilities: workspaceCapabilitiesOutputSchema,
        skillDiagnostics: z.array(z.unknown()).optional(),
        preparation: z.unknown(),
        routingDecision: z.object({
          route: z.enum(["delegated", "direct", "adaptive"]),
          devspaceFirstRequested: z.boolean(),
          reason: z.string(),
        }),
        recommendedAction: z.enum(["confirm_workflow_direction", "continue_discussion", "continue_design", "implement_with_devspace", "run_subagent_task"]),
        workSessionId: z.string().optional(),
        instruction: z.string(),
      },
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: true },
    },
    async ({ path, request, intent, result, boundaries, verification, implementationRoute, mode, baseRef }, { _meta }) => {
      const startedAt = performance.now();
      const {
        workspace,
        agentsFiles,
        availableAgentsFiles,
        workspaceReused,
        includeBootstrapContext,
      } = await workspaces.openWorkspace(
        { path, mode, baseRef },
        { conversationScopeId: openAiConversationScopeId(_meta) },
      );
      withWorkflowControlPlane(config, (control) => control.migrateLegacyWorkspace(workspace.id, workspace.root));
      const routingDecision = implementationRoutingDecision(config, request, intent, implementationRoute);
      const preparation = withWorkflowControlPlane(config, (control) => control.prepareWork({
        workspaceId: workspace.id,
        workspaceRoot: workspace.root,
        request,
        intent,
        result,
        boundaries,
        verification,
        implementationRoute: routingDecision.route,
      }));
      await ensureRunForPreparation(config, preparation, {
        intent,
        taskContent: request,
      });
      const recommendedAction = recommendedActionForPreparation(preparation, intent);
      const workSessionId = preparation.context?.session?.id;
      if (config.widgets === "changes") {
        void reviewCheckpoints.initializeWorkspace({
          workspaceId: workspace.id,
          root: workspace.root,
        });
      }
      const cardSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));
      const cardAgentProviders = config.subagents ? localAgentProviders : [];
      const cardAgents = workspace.agentProfiles.map((profile) => {
        const summary = summarizeLocalAgentProfile(profile);
        const availability = cardAgentProviders.find((provider) => provider.name === summary.provider);
        const policySupported = availability?.supportedExecutionPolicies.includes(summary.executionPolicy);
        return {
          ...summary,
          providerAvailable: availability ? availability.available && policySupported === true : undefined,
          providerUnavailableReason: availability?.available && !policySupported
            ? `${summary.provider} cannot enforce ${summary.executionPolicy}`
            : availability?.reason,
        };
      });
      const cardAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));
      const cardAvailableAgentsFiles = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));
      const visibleSkills = includeBootstrapContext ? cardSkills : [];
      const visibleAgentProviders = includeBootstrapContext ? cardAgentProviders : [];
      const visibleAgents = includeBootstrapContext ? cardAgents : [];
      const loadedAgentsFiles = includeBootstrapContext ? cardAgentsFiles : [];
      const availableAgentsFileOutputs = includeBootstrapContext ? cardAvailableAgentsFiles : [];
      const capabilities = unifiedWorkspaceCapabilities(config);
      const instruction = [
        workspaceReused
          ? `Workspace ${workspace.id} is already open for this checkout in this conversation. Reuse it and continue following the previously supplied project context.`
          : config.readOnlyLab
            ? unifiedWorkspaceInstruction(config)
            : "Reuse this workspaceId and follow applicable project instructions.",
        preparedWorkspaceInstruction(preparation, intent, recommendedAction),
      ].join(" ");
      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            workspaceReused
              ? `Workspace already open as ${workspace.id}.`
              : workspace.mode === "worktree"
                ? `Opened isolated worktree workspace ${workspace.id}.`
                : `Opened workspace ${workspace.id}.`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions: ${loadedAgentsFiles.map((file) => file.path).join(", ")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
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
            capabilities.delegation.providersEnabled
              ? "Delegation is available under the current Task authority and safety gates."
              : undefined,
            `Workflow preparation: ${preparation.outcome}. ${preparation.message}`,
            `Implementation routing: ${routingDecision.route}. ${routingDecision.reason}`,
            `Recommended action: ${recommendedAction}${workSessionId ? ` (workSessionId: ${workSessionId})` : ""}.`,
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
            mode: workspace.mode,
            workspaceReused,
            includeBootstrapContext,
            summary: {
              agentsFiles: cardAgentsFiles.length,
              availableAgentsFiles: cardAvailableAgentsFiles.length,
              skills: cardSkills.length,
              agentProviders: cardAgentProviders.length,
              agents: cardAgents.length,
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
          capabilities,
          ...(includeBootstrapContext
            ? {
                agentsFiles: loadedAgentsFiles,
                availableAgentsFiles: availableAgentsFileOutputs,
                skills: visibleSkills,
                agentProviders: visibleAgentProviders,
                agents: visibleAgents,
                skillDiagnostics: workspace.skillDiagnostics,
              }
            : {}),
          preparation,
          routingDecision,
          recommendedAction,
          workSessionId,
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
          "When this path enters a directory with nested AGENTS.md or CLAUDE.md, DevSpace returns those instructions with the file content.",
          config.skillsEnabled
            ? "Skill files may be read outside the workspace only when the user explicitly requests one or its process materially affects safety or quality; Skill selection remains an internal implementation detail."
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
      const agentsFiles = readPath.skillRead
        ? []
        : await workspaces.loadAgentsFilesForPath(workspace, readPath.absolutePath);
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
      const content = [...response.content, ...instructionContent(agentsFiles, workspace.root)];

      const summary = {
        ...textSummary(content),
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
        content,
        _meta: {
          tool: toolNames.read,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: { content },
          },
        },
        structuredContent: {
          result: contentText(content),
        },
      };
    },
  );

  registerAppTool(
    server,
    TOOL_NAMES.workflow.runSkill,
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
      const activation = activateSkill({
        workspaceRoot: workspace.root,
        skills: workspace.skills,
        nameOrAlias: skillName,
        topic,
      });

      if (!activation) {
        const available = searchWorkflowSkills({ workspaceRoot: workspace.root, skills: workspace.skills, limit: 100 })
          .map((item) => item.name).join(", ");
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

      const { skill, instructions, constraints, recommendedFirstAction } = activation;
      const formattedPath = skill.path;
      const result = activation.text;
      const content = [textBlock(result)];
      if (skill.loadedSkill) workspaces.markSkillActivated(workspace, skill.loadedSkill);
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
    TOOL_NAMES.workflow.searchSkills,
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
    TOOL_NAMES.workflow.resolveSkill,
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
    TOOL_NAMES.workflow.getPlan,
    {
      title: "Get plan",
      description: "Read the current durable workflow plan for this workspace.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Legacy workspace-scoped lookup."),
        workSessionId: z.string().optional().describe("Preferred Work Session context."),
        milestoneId: z.string().optional().describe("Direct Milestone lookup when no Session exists."),
      },
      outputSchema: resultOutputSchema({
        plan: z.unknown().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, workSessionId, milestoneId }) => {
      const startedAt = performance.now();
      const plan = workSessionId
        ? withWorkflowControlPlane(config, (control) => control.getSessionContext(workSessionId).plan)
        : milestoneId
          ? withWorkflowControlPlane(config, (control) => control.getPlanByMilestone(milestoneId))
          : await getWorkflowPlan(config.stateDir, requireWorkspace(workspaces, workspaceId).root);
      const result = formatPlan(plan);
      logToolCall(config, {
        tool: "get_plan",
        workspaceId: workspaceId ?? workSessionId ?? milestoneId,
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
    TOOL_NAMES.workflow.updatePlan,
    {
      title: "Update plan",
      description:
        "Create or update the durable workflow plan. Reload get_plan first and pass expectedRevision to avoid overwriting another agent's plan.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Legacy workspace-scoped update."),
        workSessionId: z.string().optional().describe("Preferred active Writer Session context."),
        milestoneId: z.string().optional().describe("Direct Milestone update when bootstrapping a Plan."),
        expectedRevision: z.number().int().min(0).describe("Current plan revision, or 0 when no plan exists."),
        title: z.string().min(1),
        summary: z.string().optional(),
        scopeIn: z.array(z.string()).default([]),
        scopeOut: z.array(z.string()).default([]),
        validation: z.array(z.string()).default([]),
        risks: z.array(z.string()).default([]),
        status: z.enum(["draft", "active", "completed", "archived"]).default("active"),
        steps: z.array(z.object({
          stepId: z.string().optional(),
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
    async ({ workspaceId, workSessionId, milestoneId, ...input }) => {
      const startedAt = performance.now();
      const plan = workSessionId
        ? withWorkflowControlPlane(config, (control) => {
            const context = control.getSessionContext(workSessionId);
            control.assertWriter(workSessionId, context.session.workspaceId);
            const { expectedRevision, ...planInput } = input;
            return control.putPlan(context.milestone.id, expectedRevision, planInput);
          })
        : milestoneId
          ? withWorkflowControlPlane(config, (control) => {
              const { expectedRevision, ...planInput } = input;
              return control.putPlan(milestoneId, expectedRevision, planInput);
            })
          : await updateWorkflowPlan(config.stateDir, requireWorkspace(workspaces, workspaceId).root, input);
      const result = formatPlan(plan);
      logToolCall(config, {
        tool: "update_plan",
        workspaceId: workspaceId ?? workSessionId ?? milestoneId,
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
    TOOL_NAMES.workflow.getGoal,
    {
      title: "Get goal",
      description: "Read the current durable workflow goal for this workspace.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Legacy workspace-scoped lookup."),
        workSessionId: z.string().optional().describe("Preferred Work Session context."),
        productLineId: z.string().optional().describe("Product Line whose active Goal should be returned."),
      },
      outputSchema: resultOutputSchema({
        goal: z.unknown().optional(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, workSessionId, productLineId }) => {
      const startedAt = performance.now();
      const goal = workSessionId
        ? withWorkflowControlPlane(config, (control) => control.getSessionContext(workSessionId).goal)
        : productLineId
          ? withWorkflowControlPlane(config, (control) => control.openProductLine(productLineId).goal)
          : await getWorkflowGoal(config.stateDir, requireWorkspace(workspaces, workspaceId).root);
      const result = formatGoal(goal);
      logToolCall(config, {
        tool: "get_goal",
        workspaceId: workspaceId ?? workSessionId ?? productLineId,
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
    TOOL_NAMES.workflow.createGoal,
    {
      title: "Create goal",
      description: "Create a durable workflow goal when no active goal exists.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Legacy workspace-scoped creation."),
        productLineId: z.string().optional().describe("Preferred Product Line owner."),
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
    async ({ workspaceId, productLineId, ...input }) => {
      const startedAt = performance.now();
      const goal = productLineId
        ? withWorkflowControlPlane(config, (control) => control.createGoal(productLineId, { ...input, status: input.status ?? "active" }))
        : await createWorkflowGoal(config.stateDir, requireWorkspace(workspaces, workspaceId).root, input);
      const result = formatGoal(goal);
      logToolCall(config, {
        tool: "create_goal",
        workspaceId: workspaceId ?? productLineId,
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
    TOOL_NAMES.workflow.updateGoal,
    {
      title: "Update goal",
      description:
        "Update the current durable workflow goal. Reload get_goal first and pass expectedRevision to avoid overwriting another agent's goal.",
      inputSchema: {
        workspaceId: z.string().optional().describe("Legacy workspace-scoped update."),
        goalId: z.string().optional().describe("Preferred Product Line Goal identifier."),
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
    async ({ workspaceId, goalId, ...input }) => {
      const startedAt = performance.now();
      const goal = goalId
        ? withWorkflowControlPlane(config, (control) => {
            const { expectedRevision, ...changes } = input;
            return control.updateGoal(goalId, expectedRevision, changes);
          })
        : await updateWorkflowGoal(config.stateDir, requireWorkspace(workspaces, workspaceId).root, input);
      const result = formatGoal(goal);
      logToolCall(config, {
        tool: "update_goal",
        workspaceId: workspaceId ?? goalId,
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
    TOOL_NAMES.workflow.writeReport,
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
    TOOL_NAMES.workflow.createAcceptance,
    {
      title: "Create acceptance report",
      description:
        "Write an acceptance report for completed direct DevSpace or delegated Codex implementation under reports/devspace-workflow/acceptance/. Inspect the source task when present, Git status, changed files, verification output, and relevant artifacts. Record exact acceptedFiles so a later safe commit remains scoped.",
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
    TOOL_NAMES.workflow.commitAccepted,
    {
      title: "Commit accepted task",
      description:
        "Preview or create a narrow Git commit for files covered by a PASS acceptance report. When the server has standing autoCommitAccepted authorization, omitting confirm commits immediately after all safety checks; explicit false always previews. Never pushes.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workSessionId: z.string().optional().describe("Required for a confirmed commit when a workflow Writer owns this Workspace."),
        acceptance: z.string().default("latest").describe("Acceptance report path/filename under reports/devspace-workflow/acceptance, or latest."),
        files: z.array(z.string()).optional().describe("Exact accepted files. Usually omitted when the report has an Accepted Files section; required for legacy reports."),
        message: z.string().min(1).max(200).describe("Single-line Git commit message."),
        confirm: z.boolean().optional().describe("False forces a no-write preview. True commits. Omit to follow the server's standing acceptance-gated commit policy."),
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
    async ({ workspaceId, workSessionId, acceptance, files, message, confirm }) => {
      const startedAt = performance.now();
      const effectiveConfirm = confirm ?? config.autoCommitAccepted;
      if (effectiveConfirm) authorizeWorkspaceWrite(config, workspaceId, workSessionId, "commit");
      const workspace = workspaces.getWorkspace(workspaceId);
      const commit = await commitAcceptedTask({
        workspaceRoot: workspace.root,
        acceptance,
        files,
        message,
        confirm: effectiveConfirm,
      });
      if (commit.committed && workSessionId) {
        withWorkflowControlPlane(config, (control) => control.completeTaskAfterCommit(workSessionId, commit.files));
      }
      const result = [
        commit.committed ? `Committed accepted task: ${commit.commit}` : "Accepted commit preview; no Git changes made.",
        `Acceptance: ${commit.acceptanceRelativePath}`,
        `Files: ${commit.files.join(", ")}`,
        `Message: ${commit.message}`,
        commit.committed
          ? "Push: not performed"
          : config.autoCommitAccepted
            ? "Preview was explicitly requested; omit confirm to use standing PASS-gated commit authorization."
            : "Next: ask the user to confirm, then repeat with confirm=true.",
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
    TOOL_NAMES.workflow.createCodexTask,
    {
      title: "Create Codex task",
      description:
        "Create a Codex-ready task under reports/devspace-workflow/codex-task/. If multiple source reports exist and source is omitted, ask the user which source to use.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workSessionId: z.string().optional().describe("Required for write-capable delegation when a workflow Writer owns this Workspace."),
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
    TOOL_NAMES.delegation.checkQuota,
    {
      title: "Check Codex quota",
      description:
        "Read live Codex five-hour and weekly quota, reserve the selected task's full implementation + risk-routed independent acceptance + one bounded repair budget, and return READY, CAUTION, BLOCKED, or UNAVAILABLE. Call before starting a Codex subagent.",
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
        reused: z.boolean(),
      }),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ workspaceId, task, model, thinking }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const resolvedTask = await resolveSubagentTask({ workspaceRoot: workspace.root, task });
      const preflight = await quotaPreflights.assess({
        workspaceId,
        taskContent: resolvedTask.content,
        model: model ?? resolvedTask.routing.model,
        thinking: thinking ?? resolvedTask.routing.thinking,
      });
      const assessment = preflight.assessment;
      const result = [
        `Task: ${resolvedTask.relativePath}`,
        formatCodexWorkflowBudget(assessment),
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
          reused: preflight.reused,
        },
      };
    },
  );

  registerAppTool(
    server,
    TOOL_NAMES.delegation.list,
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
          requestedModel: z.string().optional(),
          acceptedModel: z.string().optional(),
          observedProvider: z.string().optional(),
          observedModel: z.string().optional(),
          usage: z.object({
            inputTokens: z.number().int().nonnegative().optional(),
            cachedInputTokens: z.number().int().nonnegative().optional(),
            outputTokens: z.number().int().nonnegative().optional(),
            reasoningOutputTokens: z.number().int().nonnegative().optional(),
            totalTokens: z.number().int().nonnegative(),
          }).optional(),
          thinking: z.string().optional(),
          executionPolicy: z.string(),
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
          requestedModel: agent.requestedModel,
          acceptedModel: agent.acceptedModel,
          observedProvider: agent.observedProvider,
          observedModel: agent.observedModel,
          usage: agent.usage,
          thinking: agent.thinking,
          executionPolicy: agent.executionPolicy,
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
    TOOL_NAMES.delegation.run,
    {
      title: "Run subagent task",
      description:
        "Start a local subagent, usually codex-worker, on a Codex task file using natural-language inputs. Defaults to the latest reports/devspace-workflow/codex-task/*.md and auto-applies that task's recommended model/effort unless overridden. Codex runs persist a full-workflow quota budget covering implementation, risk-routed independent acceptance, and one bounded repair; they do not start on CAUTION, BLOCKED, or unavailable results without explicit allowQuotaRisk approval.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workSessionId: z.string().optional().describe("Required for write-capable delegation when a workflow Writer owns this Workspace."),
        agent: z.string().default("codex-worker").describe("Subagent profile, provider, or existing agent id. Defaults to codex-worker."),
        task: z.string().default("latest").describe("Codex task path/filename under reports/devspace-workflow/codex-task, or latest."),
        prompt: z.string().optional().describe("Optional extra natural-language instruction to append to the task prompt."),
        model: z.string().optional().describe("Optional model override, for example gpt-5.6-sol, gpt-5.6-terra, gpt-5.6-luna, or a supported fallback model. Defaults to the task routing or profile."),
        thinking: z.string().optional().describe("Optional thinking override, for example low, medium, high, xhigh, max, or ultra when supported by the selected model. Defaults to the task routing or profile."),
        executionPolicy: z.enum(["read_only", "workspace_write", "full_access"]).optional().describe("Optional execution-policy override. Defaults to the profile or the existing session. Unsupported provider-policy combinations fail closed."),
        allowQuotaRisk: z.boolean().default(false).describe("Explicit user-approved override for CAUTION, BLOCKED, or unavailable Codex quota preflight results."),
        autoAccept: z.boolean().default(true).describe("Automatically run an independent read-only acceptance pass after implementation."),
        maxRepairAttempts: z.number().int().min(0).max(1).default(1).describe("Maximum bounded repair attempts after failed acceptance."),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe("Optional JSON Schema for provider-native structured output. Supported natively by Codex and Claude."),
      },
      outputSchema: resultOutputSchema({
        agentId: z.string(),
        status: z.string(),
        profileName: z.string(),
        provider: z.string(),
        model: z.string().optional(),
        requestedModel: z.string().optional(),
        acceptedModel: z.string().optional(),
        observedProvider: z.string().optional(),
        observedModel: z.string().optional(),
        usage: z.object({
          inputTokens: z.number().int().nonnegative().optional(),
          cachedInputTokens: z.number().int().nonnegative().optional(),
          outputTokens: z.number().int().nonnegative().optional(),
          reasoningOutputTokens: z.number().int().nonnegative().optional(),
          totalTokens: z.number().int().nonnegative(),
        }).optional(),
        thinking: z.string().optional(),
        executionPolicy: z.string(),
        taskPath: z.string(),
        taskRelativePath: z.string(),
        quotaAssessment: z.unknown().optional(),
        quotaReused: z.boolean(),
      }),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ workspaceId, workSessionId, agent, task, prompt, model, thinking, executionPolicy, allowQuotaRisk, autoAccept, maxRepairAttempts, outputSchema }) => {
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
      let provider: LocalAgentProvider;
      let effectiveModel: string | undefined;
      let effectiveThinking: string | undefined;
      let effectivePolicy: LocalAgentExecutionPolicy;
      let quotaAssessment: CodexWorkflowBudgetAssessment | undefined;
      let quotaReused = false;
      let quotaBlockError: WorkflowError | undefined;
      let workflowTaskId: string | undefined;
      let workflowRunId: string | undefined;
      try {
        const existing = store.get(agent);
        let target: ReturnType<typeof resolveLocalAgentTarget>;

        if (existing) {
          if (!isLocalAgentProvider(existing.provider)) {
            throw new Error(`Unknown subagent provider for existing session: ${existing.provider}`);
          }
          provider = existing.provider;
          effectiveModel = model ?? resolvedTask.routing.model ?? existing.model;
          effectiveThinking = thinking ?? resolvedTask.routing.thinking ?? existing.thinking;
          effectivePolicy = executionPolicy ?? existing.executionPolicy;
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
          effectivePolicy = executionPolicy ?? target.executionPolicy;
        }
        assertLocalAgentProviderAvailable(provider);

        if (provider === "codex") {
          const preflight = await quotaPreflights.assess({
            workspaceId,
            taskContent: resolvedTask.content,
            model: effectiveModel,
            thinking: effectiveThinking,
          });
          quotaAssessment = preflight.assessment;
          quotaReused = preflight.reused;
          if (quotaAssessment.verdict !== "READY" && !allowQuotaRisk) {
            quotaBlockError = new WorkflowError({
              code: quotaAssessment.verdict === "UNAVAILABLE"
                ? "QUOTA_UNAVAILABLE"
                : "QUOTA_BLOCKED",
              message: [
                formatCodexWorkflowBudget(quotaAssessment),
                "Codex worker was not started.",
                "Wait for reset, lower model/thinking, split the task, or explicitly approve allowQuotaRisk=true.",
              ].join("\n"),
              retryable: false,
              recoveryAction: quotaAssessment.verdict === "CAUTION"
                ? "SPLIT_TASK"
                : quotaAssessment.verdict === "BLOCKED"
                  ? "WAIT_FOR_QUOTA"
                  : "MANUAL_REVIEW",
              details: {
                verdict: quotaAssessment.verdict,
                task: resolvedTask.relativePath,
              },
            });
          }
        }

      } finally {
        store.close();
      }

      if (effectivePolicy !== "read_only") {
        authorizeWorkspaceWrite(config, workspaceId, workSessionId, "delegated");
        if (autoAccept && !workSessionId) {
          throw new Error(
            "Automatic delegated acceptance requires a managed Writer Session. Open or prepare the implementation Task first.",
          );
        }
      }
      if (workSessionId) {
        const context = withWorkflowControlPlane(
          config,
          (control) => control.getSessionContext(workSessionId),
        );
        workflowTaskId = context.task.id;
        const run = await ensureWorkflowRun({
          stateDir: config.stateDir,
          session: context.session,
          actualRoute: effectivePolicy === "read_only" ? undefined : "delegated",
        });
        workflowRunId = run.id;
        ensureDynamicWorkflowPlan(config, {
          runId: run.id,
          intent: "implement",
          route: context.session.implementationRoute,
          taskContent: resolvedTask.content,
          quota: quotaAssessment,
          allowQuotaRisk,
          replan: true,
        });
        if (quotaAssessment) {
          const budgets = new WorkflowQuotaBudgetStore(config.stateDir);
          try {
            budgets.put({
              taskId: context.task.id,
              workSessionId,
              assessment: quotaAssessment,
            });
          } finally {
            budgets.close();
          }
          const runs = new WorkflowRunStore(config.stateDir);
          try {
            runs.appendEvent(run.id, "quota_budget_assessed", quotaAssessment);
          } finally {
            runs.close();
          }
        }
      }
      if (quotaBlockError) throw quotaBlockError;

      const record = await localAgentRunner.start({
        workspaceId,
        workspaceRoot: workspace.root,
        target: agent,
        prompt: subagentPrompt,
        model: effectiveModel,
        requestedModel: model ?? resolvedTask.routing.model,
        thinking: effectiveThinking,
        executionPolicy: effectivePolicy,
        purpose: "implementation",
        workflowRunId,
        schema: outputSchema,
      }, {
        kind: "in_process",
        schedule(run) {
          appendWorkflowRunEvent(config, workflowRunId, "agent_scheduled", {
            agentId: run.agentId,
            model: effectiveModel,
            thinking: effectiveThinking,
            executionPolicy: effectivePolicy,
          });
          queueMicrotask(() => {
            void executeDelegatedWorkflow({
              config,
              runner: localAgentRunner,
              bootId: localAgentBootId,
              workspaceId,
              workspaceRoot: workspace.root,
              workSessionId,
              taskRelativePath: resolvedTask.relativePath,
              taskContent: resolvedTask.content,
              workflowTaskId,
              workflowRunId,
              quotaBudget: quotaAssessment,
              implementation: run,
              autoAccept,
              maxRepairAttempts,
            }).catch((error) => {
              logEvent(config.logging, "error", "delegated_workflow_failed", {
                agentId: run.agentId,
                workspaceId,
                error: errorMessage(error),
              });
            });
          });
        },
      });
      const result = [
        `Started subagent: ${formatLocalAgentLine(record)}`,
        `Task: ${resolvedTask.relativePath}`,
        quotaAssessment ? `Quota: ${quotaAssessment.verdict}${allowQuotaRisk && quotaAssessment.verdict !== "READY" ? " (explicit override)" : ""}` : undefined,
        quotaAssessment ? `Quota preflight: ${quotaReused ? "reused" : "fresh"}` : undefined,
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
          status: record.status,
          profileName: record.profileName,
          provider: record.provider,
          model: record.model,
          requestedModel: record.requestedModel,
          acceptedModel: record.acceptedModel,
          observedProvider: record.observedProvider,
          observedModel: record.observedModel,
          usage: record.usage,
          thinking: record.thinking,
          executionPolicy: record.executionPolicy,
          taskPath: resolvedTask.path,
          taskRelativePath: resolvedTask.relativePath,
          quotaAssessment,
          quotaReused,
        },
      };
    },
  );

  registerAppTool(
    server,
    TOOL_NAMES.delegation.resume,
    {
      title: "Resume subagent",
      description:
        "Continue an existing local subagent session with a natural-language instruction. The provider session, model, thinking level, and execution policy are reused unless explicitly overridden.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        workSessionId: z.string().optional().describe("Required when resuming a write-capable agent under a workflow Writer."),
        agentId: z.string().min(1).describe("Existing subagent id or unique prefix returned by run_subagent_task."),
        prompt: z.string().min(1).describe("Natural-language continuation instruction."),
        model: z.string().optional().describe("Optional model override."),
        thinking: z.string().optional().describe("Optional thinking override."),
        executionPolicy: z.enum(["read_only", "workspace_write", "full_access"]).optional(),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe("Optional JSON Schema for provider-native structured output."),
      },
      outputSchema: resultOutputSchema({
        agentId: z.string(),
        status: z.string(),
        provider: z.string(),
        model: z.string().optional(),
        thinking: z.string().optional(),
        executionPolicy: z.string(),
      }),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ workspaceId, workSessionId, agentId, prompt, model, thinking, executionPolicy, outputSchema }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const store = createLocalAgentStore(config);
      let existing: LocalAgentRecord;
      try {
        const found = store.get(agentId);
        if (!found || found.workspaceRoot !== workspace.root) {
          throw new Error(`Unknown subagent id for this workspace: ${agentId}`);
        }
        existing = found;
      } finally {
        store.close();
      }

      const effectivePolicy = executionPolicy ?? existing.executionPolicy;
      let workflowRunId: string | undefined;
      if (effectivePolicy !== "read_only") {
        authorizeWorkspaceWrite(config, workspaceId, workSessionId, "delegated");
      }
      if (workSessionId) {
        const context = withWorkflowControlPlane(
          config,
          (control) => control.getSessionContext(workSessionId),
        );
        const run = await ensureWorkflowRun({
          stateDir: config.stateDir,
          session: context.session,
          actualRoute: effectivePolicy === "read_only" ? undefined : "delegated",
        });
        workflowRunId = run.id;
      }
      const record = await localAgentRunner.start({
        workspaceId,
        workspaceRoot: workspace.root,
        target: existing.id,
        prompt,
        model,
        thinking,
        executionPolicy: effectivePolicy,
        purpose: existing.purpose,
        workflowRunId,
        schema: outputSchema,
      }, {
        kind: "in_process",
        schedule(run) {
          queueMicrotask(() => {
            void localAgentRunner.execute({
              agentId: run.agentId,
              runId: run.runId,
              prompt: run.prompt,
              schema: run.schema,
              schedulerKind: "in_process",
              schedulerHandle: localAgentBootId,
            }).catch((error) => {
              logEvent(config.logging, "error", "resumed_subagent_failed", {
                agentId: run.agentId,
                workspaceId,
                error: errorMessage(error),
              });
            });
          });
        },
      });
      const result = [
        `Resumed subagent: ${formatLocalAgentLine(record)}`,
        `Show result: show_subagent agentId=${record.id}`,
      ].join("\n");
      logToolCall(config, {
        tool: TOOL_NAMES.delegation.resume,
        workspaceId,
        path: record.id,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: {
          result,
          agentId: record.id,
          status: record.status,
          provider: record.provider,
          model: record.model,
          thinking: record.thinking,
          executionPolicy: record.executionPolicy,
        },
      };
    },
  );

  registerAppTool(
    server,
    TOOL_NAMES.delegation.cancel,
    {
      title: "Cancel subagent",
      description:
        "Cancel a starting or running local subagent. Codex and Claude receive an abort signal; detached workers also receive SIGTERM. Completed sessions are returned unchanged.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier returned by open_workspace."),
        agentId: z.string().min(1).describe("Subagent id or unique prefix."),
      },
      outputSchema: resultOutputSchema({
        agentId: z.string(),
        status: z.string(),
      }),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ workspaceId, agentId }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const store = createLocalAgentStore(config);
      try {
        const existing = store.get(agentId);
        if (!existing || existing.workspaceRoot !== workspace.root) {
          throw new Error(`Unknown subagent id for this workspace: ${agentId}`);
        }
      } finally {
        store.close();
      }
      const record = localAgentRunner.cancel(agentId);
      const result = `Subagent ${record.id}: ${record.status}${record.error ? ` (${record.error})` : ""}`;
      logToolCall(config, {
        tool: TOOL_NAMES.delegation.cancel,
        workspaceId,
        path: record.id,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });
      return {
        content: [textBlock(result)],
        structuredContent: { result, agentId: record.id, status: record.status },
      };
    },
  );

  registerAppTool(
    server,
    TOOL_NAMES.delegation.show,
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
          requestedModel: z.string().optional(),
          acceptedModel: z.string().optional(),
          observedProvider: z.string().optional(),
          observedModel: z.string().optional(),
          usage: z.object({
            inputTokens: z.number().int().nonnegative().optional(),
            cachedInputTokens: z.number().int().nonnegative().optional(),
            outputTokens: z.number().int().nonnegative().optional(),
            reasoningOutputTokens: z.number().int().nonnegative().optional(),
            totalTokens: z.number().int().nonnegative(),
          }).optional(),
          thinking: z.string().optional(),
          executionPolicy: z.string(),
          providerSessionId: z.string().optional(),
          updatedAt: z.string(),
        }),
        finalResponse: z.string().optional(),
        error: z.string().optional(),
        structuredOutput: z.unknown().optional(),
        children: z.array(z.object({
          id: z.string(),
          status: z.string(),
          purpose: z.string().optional(),
          updatedAt: z.string(),
        })),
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
          requestedModel: record.requestedModel,
          acceptedModel: record.acceptedModel,
          observedProvider: record.observedProvider,
          observedModel: record.observedModel,
          usage: record.usage,
          thinking: record.thinking,
          executionPolicy: record.executionPolicy,
          providerSessionId: record.providerSessionId,
          updatedAt: record.updatedAt,
        };
        const children = store.listChildren(record.id).map((child) => ({
          id: child.id,
          status: child.status,
          purpose: child.purpose,
          updatedAt: child.updatedAt,
        }));
        const structuredOutput = tryParseStructuredOutput(record.latestResponse);
        const result = [
          formatLocalAgentLine(record),
          children.length > 0
            ? `Workflow children: ${children.map((child) => `${child.purpose ?? "agent"}=${child.id}(${child.status})`).join(", ")}`
            : undefined,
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
            children,
            finalResponse: record.latestResponse,
            error: record.error,
            structuredOutput,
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
        workSessionId: z.string().optional().describe("Required when a workflow Writer owns this Workspace."),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, workSessionId, ...input }) => {
      const startedAt = performance.now();
      authorizeWorkspaceWrite(config, workspaceId, workSessionId);
      const workspace = workspaces.getWorkspace(workspaceId);
      const path = workspaces.resolvePath(workspace, input.path);
      const agentsFiles = await workspaces.loadAgentsFilesForPath(workspace, path);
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
      const content = [...response.content, ...instructionContent(agentsFiles, workspace.root)];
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
        content,
        _meta: {
          tool: toolNames.write,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content,
              patch,
            },
          },
        },
        structuredContent: {
          result: contentText(content),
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
        workSessionId: z.string().optional().describe("Required when a workflow Writer owns this Workspace."),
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
    async ({ workspaceId, workSessionId, ...input }) => {
      const startedAt = performance.now();
      authorizeWorkspaceWrite(config, workspaceId, workSessionId);
      const workspace = workspaces.getWorkspace(workspaceId);
      const path = workspaces.resolvePath(workspace, input.path);
      const agentsFiles = await workspaces.loadAgentsFilesForPath(workspace, path);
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
      const editContent = [
        textBlock(editResultText),
        ...instructionContent(agentsFiles, workspace.root),
      ];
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
      TOOL_NAMES.direct.applyPatch,
      {
        title: "Apply patch",
        description:
          "Apply one Codex-style patch inside an open workspace. Supports adding, overwriting, updating, deleting, and moving files. Earlier successful file changes remain if a later patch action fails. Use this for all file modifications. Paths must be relative to the workspace. Call open_workspace first and pass workspaceId.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe("Workspace identifier returned by open_workspace."),
          workSessionId: z.string().optional().describe("Required when a workflow Writer owns this Workspace."),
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
      async ({ workspaceId, workSessionId, patch }) => {
        const startedAt = performance.now();
        authorizeWorkspaceWrite(config, workspaceId, workSessionId);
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
      TOOL_NAMES.direct.showChanges,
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
        const path = input.path
          ? workspaces.resolvePath(workspace, input.path)
          : workspace.root;
        const agentsFiles = await workspaces.loadAgentsFilesForPath(workspace, path);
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

        const content = [...response.content, ...instructionContent(agentsFiles, workspace.root)];
        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(content),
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
          content,
          _meta: {
            tool: toolNames.grep,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content },
            },
          },
          structuredContent: {
            result: contentText(content),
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
        const path = input.path
          ? workspaces.resolvePath(workspace, input.path)
          : workspace.root;
        const agentsFiles = await workspaces.loadAgentsFilesForPath(workspace, path);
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

        const content = [...response.content, ...instructionContent(agentsFiles, workspace.root)];
        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(content),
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
          content,
          _meta: {
            tool: toolNames.glob,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content },
            },
          },
          structuredContent: {
            result: contentText(content),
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
        const path = workspaces.resolvePath(workspace, input.path);
        const agentsFiles = await workspaces.loadAgentsFilesForPath(workspace, path);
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

        const content = [...response.content, ...instructionContent(agentsFiles, workspace.root)];
        const summary = textSummary(content);
        logToolCall(config, {
          tool: toolNames.ls,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          content,
          _meta: {
            tool: toolNames.ls,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content },
            },
          },
          structuredContent: {
            result: contentText(content),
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
        workSessionId: z.string().optional().describe("Required when a workflow Writer owns this Workspace."),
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
    async ({ workspaceId, workSessionId, workingDirectory, ...input }) => {
      const startedAt = performance.now();
      authorizeWorkspaceWrite(config, workspaceId, workSessionId);
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(
        workspace,
        workingDirectory,
      );
      const agentsFiles = await workspaces.loadAgentsFilesForPath(workspace, cwd, "directory");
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

      const content = [...response.content, ...instructionContent(agentsFiles, workspace.root)];
      const summary = {
        command: input.command,
        workingDirectory: workingDirectory ?? ".",
        ...textSummary(content),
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
        content,
        _meta: {
          tool: toolNames.shell,
          card: {
            workspaceId,
            path: workingDirectory,
            summary,
            payload: { content },
          },
        },
        structuredContent: {
          result: contentText(content),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex" && !config.readOnlyLab) {
    registerCodexProcessTools(server, config, workspaces, processSessions);
  }

  if (config.artifactsEnabled && isArtifactDownloadSupportedPlatform()) {
    registerArtifactTools(server, {
      config,
      workspaces,
      incomingArtifactAdapters,
      registerTool: registerAppTool,
    });
  }

  return server;
}

export interface CreateServerOptions {
  incomingArtifactAdapters?: readonly IncomingArtifactAdapter[];
}

export function createServer(
  config = loadConfig(),
  options: CreateServerOptions = {},
): RunningServer {
  const incomingArtifactAdapters = options.incomingArtifactAdapters
    ?? [createOpenAIIncomingArtifactAdapter()];
  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));
  const app = createMcpExpressApp({
    host: config.host,
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  const transports = new McpSessionRegistry<Transport>({
    maxSessions: config.mcpSessionMax,
    handshakeTimeoutMs: config.mcpSessionHandshakeTimeoutMs,
  });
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
  const localAgentRuntime = initializeLocalAgentRuntime(config);

  const logSessionCloseResults = (
    reason:
      | "initialization_failed"
      | "handshake_timeout"
      | "idle_timeout"
      | "session_limit"
      | "server_shutdown",
    results: McpSessionCloseResult[],
  ) => {
    for (const result of results) {
      if (result.error) {
        logEvent(config.logging, "warn", "mcp_session_close_failed", {
          reason,
          sessionIdPrefix: sessionIdPrefix(result.sessionId),
          error: result.error instanceof Error ? result.error.message : String(result.error),
        });
        continue;
      }

      logEvent(config.logging, "info", "mcp_session_closed", {
        reason,
        sessionIdPrefix: sessionIdPrefix(result.sessionId),
      });
    }
  };

  const sessionCleanupTimer = setInterval(() => {
    void (async () => {
      logSessionCloseResults("handshake_timeout", await transports.closeStaleHandshakes());
      logSessionCloseResults("idle_timeout", await transports.closeIdle(config.mcpSessionIdleTimeoutMs));
      logSessionCloseResults("session_limit", await transports.closeExcess(config.mcpSessionMax));
    })();
  }, config.mcpSessionCleanupIntervalMs);
  sessionCleanupTimer.unref();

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
    res.json({
      ok: true,
      name: "devspace-lab",
      version: DEVSPACE_VERSION.version,
      mcpSessions: {
        active: transports.size,
        sessions: transports.size,
        activeRequests: transports.activeRequests,
        initializing: transports.initializingSessions,
        pendingReservations: transports.pendingReservations,
        occupiedCapacity: transports.occupiedCapacity,
        maximum: transports.maxSessions,
        handshakeTimeoutMs: config.mcpSessionHandshakeTimeoutMs,
        idleTimeoutMs: config.mcpSessionIdleTimeoutMs,
        cleanupIntervalMs: config.mcpSessionCleanupIntervalMs,
      },
      subagentProviders: localAgentProviders.map(({ name, available }) => ({ name, available })),
      diagnostics: collectRuntimeDiagnostics(config.stateDir),
    });
  });

  app.all("/mcp", async (req, res) => {
    const requestId = res.locals.requestId as string | undefined;
    const sessionId = req.header("mcp-session-id");
    const initializeRequest = req.method === "POST" && isInitializeRequest(req.body);
    const initializedNotification = req.method === "POST"
      && containsJsonRpcMethod(req.body, "notifications/initialized");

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

    if (initializeRequest) {
      const { declaredClient, clientAccess } = handleClientAccessInitialize(
        res,
        req.body,
        config.clientAccess,
      );
      const clientFields = {
        requestId,
        clientName: declaredClient?.name,
        clientTitle: declaredClient?.title,
        clientVersion: declaredClient?.version,
        clientIdentities: declaredClient?.identities ?? [],
        oauthClientIdPrefix: req.auth.clientId?.slice(0, 8),
        accessMode: config.clientAccess.mode,
        accessReason: clientAccess.reason,
        matchedClient: clientAccess.matchedClient,
        ...requestLogFields(req, config),
      };
      logEvent(
        config.logging,
        clientAccess.allowed ? "info" : "warn",
        "mcp_client_observed",
        clientFields,
      );
      if (!clientAccess.allowed) {
        logEvent(config.logging, "warn", "mcp_client_denied", clientFields);
        return;
      }
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      sessionIdPresent: Boolean(sessionId),
      sessionIdPrefix: sessionIdPrefix(sessionId),
      isInitialize: initializeRequest,
    });

    let transport: Transport | undefined;
    let reservation: McpSessionReservation | undefined;
    let reservationCommitted = false;
    let activeSessionId: string | undefined;

    try {
      if (sessionId) {
        transport = transports.markActive(sessionId);
        if (!transport) {
          sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
          return;
        }
        activeSessionId = sessionId;
      } else if (initializeRequest) {
        reservation = transports.tryReserveSlot();
        if (!reservation) {
          logEvent(config.logging, "warn", "mcp_session_capacity_rejected", {
            requestId,
            occupiedCapacity: transports.occupiedCapacity,
            maximum: transports.maxSessions,
            ...requestLogFields(req, config),
          });
          sendJsonRpcError(
            res,
            503,
            -32004,
            "MCP session capacity reached",
            extractJsonRpcId(req.body),
          );
          return;
        }
        logSessionCloseResults("session_limit", await reservation.evictedCloseResults);
        const reservationId = reservation.id;

        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            if (!transport) {
              throw new Error("MCP transport missing during session initialization");
            }
            transports.commitReservation(reservationId, newSessionId, transport);
            reservationCommitted = true;
            activeSessionId = newSessionId;
            logEvent(config.logging, "info", "mcp_session_created", {
              requestId,
              sessionIdPrefix: sessionIdPrefix(newSessionId),
              ...requestLogFields(req, config),
            });
          },
        });
        transports.attachReservationTransport(reservationId, transport);

        transport.onclose = () => {
          const closedSessionId = transport?.sessionId;
          if (closedSessionId && transports.remove(closedSessionId)) {
            logEvent(config.logging, "info", "mcp_session_closed", {
              reason: "transport_close",
              sessionIdPrefix: sessionIdPrefix(closedSessionId),
            });
          }
        };

        const server = createMcpServer(
          config,
          workspaces,
          reviewCheckpoints,
          processSessions,
          localAgentProviders,
          localAgentRuntime,
          incomingArtifactAdapters,
        );
        await server.connect(transport);
      } else {
        sendJsonRpcError(res, 400, -32000, "No valid MCP session");
        return;
      }

      await transport.handleRequest(req, res, req.body);
      if (initializedNotification && sessionId) {
        transports.completeHandshake(sessionId);
      }
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    } finally {
      if (activeSessionId) {
        try {
          transports.markIdle(activeSessionId);
        } catch (error) {
          logEvent(config.logging, "error", "mcp_session_activity_error", {
            requestId,
            sessionIdPrefix: sessionIdPrefix(activeSessionId),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (reservation && !reservationCommitted) {
        const released = transports.releaseReservation(reservation.id);
        if (transport && released) {
          const pendingSessionId = transport.sessionId ?? reservation.id;
          let closeResult: McpSessionCloseResult;
          try {
            await transport.close();
            closeResult = { sessionId: pendingSessionId };
          } catch (error) {
            closeResult = { sessionId: pendingSessionId, error };
          }
          logSessionCloseResults("initialization_failed", [closeResult]);
        }
      }
    }
  });

  let closePromise: Promise<void> | undefined;
  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      closePromise ??= (async () => {
        clearInterval(sessionCleanupTimer);
        const results = await transports.closeAll();
        logSessionCloseResults("server_shutdown", results);
        processSessions.shutdown();
        oauthProvider.close();
        workspaceStore.close?.();
      })();
      return closePromise;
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
    const artifactDownloadStatus = !config.artifactsEnabled
      ? "disabled"
      : isArtifactDownloadSupportedPlatform()
        ? "enabled"
        : `unsupported on ${process.platform}`;
    console.log(`native artifact download: ${artifactDownloadStatus}`);
    if (config.subagents) {
      console.log(`subagent providers: ${formatLocalAgentProviderAvailabilitySummary(localAgentProviders)}`);
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };
  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}
