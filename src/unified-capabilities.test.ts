import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ServerConfig } from "./config.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { createMcpServer } from "./server.js";
import {
  directWorkspaceToolsEnabled,
  restrictedShellBlockReason,
  unifiedWorkspaceCapabilities,
  unifiedWorkspaceInstruction,
} from "./unified-capabilities.js";
import { WorkspaceRegistry } from "./workspaces.js";
import { enabledToolNames } from "./tool-catalog.js";

const root = await mkdtemp(join(tmpdir(), "devspace-unified-lab-test-"));
const workspaceRoot = join(root, "workspace");
const config: ServerConfig = {
  host: "127.0.0.1",
  port: 7677,
  oauth: {
    ownerToken: "test-owner-token-1234567890",
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlSeconds: 86400,
    scopes: ["devspace"],
    allowedRedirectHosts: ["localhost"],
  },
  allowedRoots: [workspaceRoot],
  allowedHosts: ["127.0.0.1"],
  publicBaseUrl: "http://127.0.0.1:7677/lab",
  toolMode: "full",
  workflowToolMode: "advanced",
  widgets: "off",
  inlineOutputCharacters: 12_000,
  stateDir: join(root, "state"),
  worktreeRoot: join(root, "worktrees"),
  artifactsEnabled: false,
  artifactMaxFileBytes: 100 * 1024 * 1024,
  skillsEnabled: true,
  skillPaths: [],
  devspaceSkillsDir: join(root, "skills"),
  devspaceAgentsDir: join(root, "agents"),
  subagents: false,
  autoCommitAccepted: false,
  agentDir: join(root, "agent-home"),
  readOnlyLab: true,
  mcpSessionIdleTimeoutMs: 600_000,
  mcpSessionCleanupIntervalMs: 60_000,
  mcpSessionHandshakeTimeoutMs: 30_000,
  mcpSessionMax: 128,
  localAgentRetentionDays: 30,
  localAgentMaxRecords: 500,
  workflowAgentCallMax: 8,
  localAgentResultMaxBytes: 1024 * 1024,
  clientAccess: {
    mode: "off",
    deniedClients: [],
  },
  logging: {
    level: "silent",
    format: "json",
    requests: false,
    assets: false,
    toolCalls: false,
    shellCommands: false,
    trustProxy: false,
  },
};

assert.equal(directWorkspaceToolsEnabled(config), true);
const capabilities = unifiedWorkspaceCapabilities(config);
assert.deepEqual(capabilities.directTools, ["read", "edit", "write", "bash", "grep", "glob", "ls"]);
assert.deepEqual(capabilities.applicationTools, [
  "get_speaking_brief",
  "record_speaking_session",
]);
assert.equal(capabilities.delegation.explicitOnly, false);
assert.equal(capabilities.delegation.automatic, true);
assert.equal(capabilities.delegation.providersEnabled, false);
assert.match(unifiedWorkspaceInstruction(config), /prepare_work/);
assert.match(unifiedWorkspaceInstruction(config), /Skills silently/);

assert.equal(restrictedShellBlockReason("pwd"), undefined);
assert.equal(restrictedShellBlockReason("git status --short --branch"), undefined);
assert.equal(restrictedShellBlockReason("npm test"), undefined);
for (const command of [
  "printf x > changed.txt",
  "cat <<EOF\nchanged\nEOF",
  "printf x | tee changed.txt",
  "python3 -c 'open(\"changed.txt\", \"w\").write(\"x\")'",
  "touch changed.txt",
]) {
  assert.match(restrictedShellBlockReason(command) ?? "", /restricted-shell policy/);
}

await writeFile(join(root, "outside.txt"), "outside\n");
const processSessions = new ProcessSessionManager();
const server = createMcpServer(
  config,
  new WorkspaceRegistry(config),
  createReviewCheckpointManager(),
  processSessions,
  [],
);
const client = new Client({ name: "devspace-unified-lab-test", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

function resultText(result: unknown): string {
  const record = result && typeof result === "object" ? result as Record<string, unknown> : {};
  const content = Array.isArray(record.content) ? record.content : [];
  return content
    .map((item) => (item && typeof item === "object" && "text" in item ? String(item.text) : ""))
    .filter(Boolean)
    .join("\n");
}

function controlData(result: unknown): Record<string, unknown> {
  const structured = (result as { structuredContent?: unknown }).structuredContent as Record<string, unknown>;
  return structured.data as Record<string, unknown>;
}

async function callExpectError(name: string, args: Record<string, unknown>): Promise<string> {
  try {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name} should return an MCP tool error`);
    return resultText(result);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const toolList = await client.listTools();
  const toolNames = toolList.tools.map((tool) => tool.name);
  assert.deepEqual([...toolNames].sort(), enabledToolNames(config).sort());
  for (const expected of [
    "list_allowed_roots",
    "open_workspace",
    "read",
    "edit",
    "write",
    "bash",
    "get_speaking_brief",
    "record_speaking_session",
    "get_plan",
    "update_plan",
    "prepare_work",
    "finish_task",
    "get_recovery_capsule",
    "show_run_timeline",
    "show_dynamic_workflow",
    "create_codex_task",
    "create_acceptance_report",
    "commit_accepted_task",
    "check_codex_quota",
    "run_subagent_task",
    "show_subagent",
    "resume_subagent",
    "cancel_subagent",
  ]) {
    assert.ok(toolNames.includes(expected), `missing unified tool: ${expected}`);
  }

  const allowedRootsResult = await client.callTool({ name: "list_allowed_roots", arguments: {} });
  assert.equal(allowedRootsResult.isError, undefined, resultText(allowedRootsResult));
  assert.deepEqual((allowedRootsResult.structuredContent as { roots: unknown[] }).roots, [{
    name: "workspace",
    path: workspaceRoot,
  }]);

  const openWorkspaceTool = toolList.tools.find((tool) => tool.name === "open_workspace");
  assert.ok(openWorkspaceTool);
  const requiredOpenFields = (openWorkspaceTool.inputSchema as { required?: string[] }).required ?? [];
  assert.ok(requiredOpenFields.includes("request"));
  assert.ok(requiredOpenFields.includes("intent"));

  const missingPreparation = await callExpectError("open_workspace", { path: workspaceRoot });
  assert.match(missingPreparation, /request|intent/i);

  const opened = await client.callTool({
    name: "open_workspace",
    arguments: {
      path: workspaceRoot,
      request: "Inspect the workspace before discussing its architecture",
      intent: "discuss",
    },
  });
  assert.equal(opened.isError, undefined, resultText(opened));
  const openedStructured = opened.structuredContent as Record<string, unknown>;
  const workspaceId = String(openedStructured.workspaceId);
  const openedCapabilities = openedStructured.capabilities as UnifiedCapabilityResult;
  assert.deepEqual(openedCapabilities.directTools, capabilities.directTools);
  assert.deepEqual(
    openedCapabilities.applicationTools,
    capabilities.applicationTools,
  );
  assert.equal(openedCapabilities.delegation.explicitOnly, false);
  assert.equal(openedCapabilities.delegation.automatic, true);
  const preparation = openedStructured.preparation as Record<string, unknown>;
  assert.equal(preparation.outcome, "discussion");
  assert.equal(openedStructured.recommendedAction, "continue_discussion");
  assert.doesNotMatch(resultText(opened), /Available skills|Execution modes/);

  const proposedWork = controlData(await client.callTool({
    name: "prepare_work",
    arguments: { workspaceId, request: "建立健康管理系统", intent: "design", result: "建立健康管理系统" },
  }));
  assert.equal(proposedWork.outcome, "confirmation_required");

  const productLine = controlData(await client.callTool({
    name: "create_product_line",
    arguments: { slug: "mcp-flow", name: "MCP Flow", workspaceId },
  }));
  const productLineId = String(productLine.id);
  const goalResult = await client.callTool({
    name: "create_goal",
    arguments: { productLineId, objective: "Cross-conversation delivery", scopeIn: [], scopeOut: [], successCriteria: [], verification: [], stopConditions: [] },
  });
  const goal = (goalResult.structuredContent as Record<string, unknown>).goal as Record<string, unknown>;
  const milestone = controlData(await client.callTool({
    name: "create_milestone",
    arguments: { productLineId, goalId: String(goal.id), title: "M1", outcome: "Resumable task", status: "active" },
  }));
  const planResult = await client.callTool({
    name: "update_plan",
    arguments: { milestoneId: String(milestone.id), expectedRevision: 0, title: "M1 plan", scopeIn: [], scopeOut: [], validation: [], risks: [], status: "active", steps: [{ step: "Implement", status: "in_progress" }] },
  });
  const plan = (planResult.structuredContent as Record<string, unknown>).plan as Record<string, unknown>;
  const task = controlData(await client.callTool({
    name: "create_task",
    arguments: { planId: String(plan.id), title: "Implement" },
  }));
  const workSession = controlData(await client.callTool({
    name: "start_work_session",
    arguments: { taskId: String(task.id), workspaceId, mode: "writer" },
  }));
  const unownedWriteResult = await client.callTool({
    name: "write",
    arguments: { workspaceId, path: "unowned.txt", content: "blocked\n" },
  });
  assert.equal(unownedWriteResult.isError, true);
  assert.match(resultText(unownedWriteResult), /active workflow Writer/);
  assert.equal(
    ((unownedWriteResult.structuredContent as Record<string, unknown>).error as Record<string, unknown>).code,
    "WRITER_REQUIRED",
  );
  const ownedWrite = await client.callTool({
    name: "write", arguments: { workspaceId, workSessionId: String(workSession.id), path: "owned.txt", content: "ok\n" },
  });
  assert.equal(ownedWrite.isError, undefined);
  await client.callTool({ name: "handoff_session", arguments: { workSessionId: String(workSession.id), completed: ["write"] } });
  const resumed = controlData(await client.callTool({ name: "resume_task", arguments: { taskId: String(task.id), workspaceId } }));
  assert.equal((resumed.task as Record<string, unknown>).id, task.id);
  assert.ok((resumed.checkpoint as Record<string, unknown>).id);
  await client.callTool({
    name: "handoff_session",
    arguments: { workSessionId: String((resumed.session as Record<string, unknown>).id), remaining: ["future work"] },
  });

  const implementationOpen = await client.callTool({
    name: "open_workspace",
    arguments: {
      path: workspaceRoot,
      request: "继续上次的任务并开始实施",
      intent: "implement",
    },
  });
  assert.equal(implementationOpen.isError, undefined, resultText(implementationOpen));
  const implementationStructured = implementationOpen.structuredContent as Record<string, unknown>;
  assert.equal(
    implementationStructured.recommendedAction,
    "run_subagent_task",
    resultText(implementationOpen),
  );
  assert.equal(
    (implementationStructured.preparation as Record<string, unknown>).outcome,
    "resumed",
  );
  assert.match(String(implementationStructured.workSessionId), /^wsn_/);
  assert.match(resultText(implementationOpen), /Recommended action: run_subagent_task/);
  const recoveryCapsule = await client.callTool({
    name: "get_recovery_capsule",
    arguments: { workSessionId: String(implementationStructured.workSessionId) },
  });
  assert.equal(recoveryCapsule.isError, undefined, resultText(recoveryCapsule));
  const capsule = (recoveryCapsule.structuredContent as Record<string, unknown>).capsule as Record<string, unknown>;
  assert.equal((capsule.task as Record<string, unknown>).status, "active");
  assert.equal(
    ((capsule.timeline as Array<Record<string, unknown>>)[0]?.kind),
    "run_started",
  );
  const runTimeline = await client.callTool({
    name: "show_run_timeline",
    arguments: { workSessionId: String(implementationStructured.workSessionId) },
  });
  assert.equal(runTimeline.isError, undefined, resultText(runTimeline));
  assert.match(resultText(runTimeline), /Run started/);
  const dynamicWorkflow = await client.callTool({
    name: "show_dynamic_workflow",
    arguments: { workSessionId: String(implementationStructured.workSessionId) },
  });
  assert.equal(dynamicWorkflow.isError, undefined, resultText(dynamicWorkflow));
  assert.match(resultText(dynamicWorkflow), /acceptance required/);
  assert.match(resultText(dynamicWorkflow), /push disabled/);
  const dynamicWorkflowValue = (
    dynamicWorkflow.structuredContent as Record<string, unknown>
  ).workflow as Record<string, unknown>;
  assert.equal(
    (dynamicWorkflowValue.policy as Record<string, unknown>).mayEscalatePermissions,
    false,
  );
  const delegatedDirectWrite = await callExpectError("write", {
    workspaceId: String(implementationStructured.workspaceId),
    workSessionId: String(implementationStructured.workSessionId),
    path: "delegated-direct-write.txt",
    content: "blocked\n",
  });
  assert.match(delegatedDirectWrite, /requires delegated implementation/);
  await client.callTool({
    name: "handoff_session",
    arguments: {
      workSessionId: String(implementationStructured.workSessionId),
      remaining: ["delegated implementation"],
    },
  });

  const activatedPlan = await client.callTool({
    name: "run_skill",
    arguments: { workspaceId, skill: "/plan", topic: "the next milestone" },
  });
  assert.equal(activatedPlan.isError, undefined);
  assert.match(resultText(activatedPlan), /Activated skill: plan/);

  // Direct tools work even when subagents are disabled, proving that direct
  // implementation does not depend on or silently invoke a provider.
  const writeResult = await client.callTool({
    name: "write",
    arguments: { workspaceId, path: "sample.txt", content: "alpha\nbeta\n" },
  });
  assert.equal(writeResult.isError, undefined);
  assert.equal(await readFile(join(workspaceRoot, "sample.txt"), "utf8"), "alpha\nbeta\n");

  const editResult = await client.callTool({
    name: "edit",
    arguments: {
      workspaceId,
      path: "sample.txt",
      edits: [{ oldText: "beta", newText: "gamma" }],
    },
  });
  assert.equal(editResult.isError, undefined);
  assert.equal(await readFile(join(workspaceRoot, "sample.txt"), "utf8"), "alpha\ngamma\n");

  const beforeMissingEdit = await readFile(join(workspaceRoot, "sample.txt"), "utf8");
  await callExpectError("edit", {
    workspaceId,
    path: "sample.txt",
    edits: [{ oldText: "missing", newText: "changed" }],
  });
  assert.equal(await readFile(join(workspaceRoot, "sample.txt"), "utf8"), beforeMissingEdit);

  await client.callTool({
    name: "write",
    arguments: { workspaceId, path: "repeated.txt", content: "same\nsame\n" },
  });
  const beforeRepeatedEdit = await readFile(join(workspaceRoot, "repeated.txt"), "utf8");
  await callExpectError("edit", {
    workspaceId,
    path: "repeated.txt",
    edits: [{ oldText: "same", newText: "changed" }],
  });
  assert.equal(await readFile(join(workspaceRoot, "repeated.txt"), "utf8"), beforeRepeatedEdit);

  const outsideError = await callExpectError("write", {
    workspaceId,
    path: "../outside.txt",
    content: "changed\n",
  });
  assert.match(outsideError, /outside allowed roots|outside workspace root/i);
  assert.equal(await readFile(join(root, "outside.txt"), "utf8"), "outside\n");

  const allowedBash = await client.callTool({
    name: "bash",
    arguments: { workspaceId, command: "pwd", timeout: 5 },
  });
  assert.equal(allowedBash.isError, undefined);
  assert.match(resultText(allowedBash), new RegExp(workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  for (const command of ["printf x > blocked.txt", "cat <<EOF\nblocked\nEOF"] ) {
    const shellError = await callExpectError("bash", { workspaceId, command, timeout: 5 });
    assert.match(shellError, /restricted-shell policy/);
  }
  await assert.rejects(() => access(join(workspaceRoot, "blocked.txt")));
} finally {
  await client.close();
  await server.close();
  processSessions.shutdown();
  await rm(root, { recursive: true, force: true });
}

for (const toolMode of ["minimal", "codex"] as const) {
  const modeRoot = await mkdtemp(join(tmpdir(), `devspace-catalog-${toolMode}-`));
  const modeConfig: ServerConfig = {
    ...config,
    toolMode,
    readOnlyLab: false,
    stateDir: join(modeRoot, "state"),
    allowedRoots: [modeRoot],
  };
  const modeProcesses = new ProcessSessionManager();
  const modeServer = createMcpServer(
    modeConfig,
    new WorkspaceRegistry(modeConfig),
    createReviewCheckpointManager(),
    modeProcesses,
    [],
  );
  const modeClient = new Client({ name: `catalog-${toolMode}`, version: "1.0.0" });
  const [modeClientTransport, modeServerTransport] = InMemoryTransport.createLinkedPair();
  try {
    await modeServer.connect(modeServerTransport);
    await modeClient.connect(modeClientTransport);
    const actual = (await modeClient.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(actual, enabledToolNames(modeConfig).sort());
  } finally {
    await modeClient.close();
    await modeServer.close();
    modeProcesses.shutdown();
    await rm(modeRoot, { recursive: true, force: true });
  }
}

interface UnifiedCapabilityResult {
  directTools: string[];
  applicationTools: string[];
  delegation: {
    explicitOnly: boolean;
    automatic: boolean;
  };
}
