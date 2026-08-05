import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import {
  LocalAgentSessionRunner,
  type ScheduledLocalAgentRun,
} from "./local-agent-session-runner.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { WorkflowError } from "./workflow-errors.js";
import { WorkflowRunStore } from "./workflow-run-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-workflow-agent-call-runner-"));

try {
  const workspaceRoot = join(root, "workspace");
  const configDir = join(root, "config");
  await mkdir(join(workspaceRoot, ".devspace", "agents"), { recursive: true });
  await writeFile(join(workspaceRoot, ".devspace", "agents", "reviewer.md"), [
    "---",
    "name: reviewer",
    "description: Managed workflow test agent.",
    "provider: codex",
    "model: test-model",
    "thinking: high",
    "access: read_only",
    "---",
    "Follow the managed task.",
  ].join("\n"));

  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: configDir,
    DEVSPACE_ALLOWED_ROOTS: workspaceRoot,
    DEVSPACE_SUBAGENTS: "1",
    DEVSPACE_WORKFLOW_AGENT_CALL_MAX: "4",
    DEVSPACE_AGENT_RESULT_MAX_BYTES: "32",
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
  });

  const control = new WorkflowControlPlane(config.stateDir);
  const product = control.createProductLine({
    slug: "managed-agent-call-runner",
    name: "Managed agent call runner",
    workspaceId: "workspace-1",
    workspaceRoot,
  });
  const goal = control.createGoal(product.id, {
    objective: "Journal managed agent calls",
    scopeIn: [],
    scopeOut: [],
    successCriteria: [],
    verification: [],
    stopConditions: [],
    status: "active",
  });
  const milestone = control.createMilestone({
    productLineId: product.id,
    goalId: goal.id,
    title: "M1",
    outcome: "Bounded agent calls",
    status: "active",
  });
  const plan = control.putPlan(milestone.id, 0, {
    title: "Agent call plan",
    scopeIn: [],
    scopeOut: [],
    validation: [],
    risks: [],
    status: "active",
    steps: [{ step: "Run calls", status: "in_progress" }],
  });
  const task = control.createTask({ planId: plan.id, title: "Run bounded calls" });
  const session = control.startWorkSession({
    taskId: task.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "delegated",
  });
  control.close();

  const runs = new WorkflowRunStore(config.stateDir);
  const workflowRun = runs.createOrResume({
    taskId: task.id,
    workSessionId: session.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    requestedRoute: "delegated",
    baseline: new Map(),
  });
  runs.close();

  let providerCalls = 0;
  let availabilityChecks = 0;
  const runner = new LocalAgentSessionRunner(config, {
    assertProviderAvailable: () => {
      availabilityChecks += 1;
      if (availabilityChecks === 4) throw new Error("provider binary missing");
    },
    runProvider: async (provider, input) => {
      providerCalls += 1;
      if (input.prompt.includes("large-result")) {
        return {
          provider,
          providerSessionId: null,
          finalResponse: "x".repeat(64),
          items: [],
        };
      }
      if (input.prompt.includes("provider-failure")) {
        throw new Error("unexpected provider explosion");
      }
      return {
        provider,
        providerSessionId: "provider-session",
        finalResponse: "done",
        items: [],
      };
    },
  });

  const first = await schedule(runner, {
    workspaceId: "workspace-1",
    workspaceRoot,
    target: "reviewer",
    prompt: "normal-result",
    purpose: "implementation",
    workflowRunId: workflowRun.id,
  });
  const completed = await runner.execute({
    ...first,
    schedulerKind: "in_process",
    schedulerHandle: "boot-1",
  });
  assert.equal(completed.status, "idle");

  const second = await schedule(runner, {
    workspaceId: "workspace-1",
    workspaceRoot,
    target: "reviewer",
    prompt: "large-result",
    purpose: "acceptance",
    workflowRunId: workflowRun.id,
  });
  const oversized = await runner.execute({
    ...second,
    schedulerKind: "in_process",
    schedulerHandle: "boot-1",
  });
  assert.equal(oversized.status, "error");
  assert.match(oversized.error ?? "", /\[RESULT_TOO_LARGE\]/);
  assert.equal(oversized.latestResponse, undefined);

  const third = await schedule(runner, {
    workspaceId: "workspace-1",
    workspaceRoot,
    target: "reviewer",
    prompt: "provider-failure",
    purpose: "repair",
    workflowRunId: workflowRun.id,
  });
  await assert.rejects(
    () => runner.execute({
      ...third,
      schedulerKind: "in_process",
      schedulerHandle: "boot-1",
      throwOnFailure: true,
    }),
    (error: unknown) =>
      error instanceof WorkflowError
      && error.code === "PROVIDER_EXECUTION_FAILED",
  );

  await assert.rejects(
    () => schedule(runner, {
      workspaceId: "workspace-1",
      workspaceRoot,
      target: "reviewer",
      prompt: "must-fail-before-provider",
      purpose: "exploration",
      workflowRunId: workflowRun.id,
    }),
    (error: unknown) =>
      error instanceof WorkflowError
      && error.code === "PROVIDER_UNAVAILABLE",
  );

  await assert.rejects(
    () => schedule(runner, {
      workspaceId: "workspace-1",
      workspaceRoot,
      target: "reviewer",
      prompt: "must-not-start",
      purpose: "exploration",
      workflowRunId: workflowRun.id,
    }),
    (error: unknown) =>
      error instanceof WorkflowError
      && error.code === "AGENT_CALL_LIMIT",
  );
  assert.equal(providerCalls, 3);

  const verifyRuns = new WorkflowRunStore(config.stateDir);
  assert.deepEqual(
    verifyRuns.listAgentCalls(workflowRun.id).map((call) => [
      call.callIndex,
      call.purpose,
      call.status,
      call.errorCode,
    ]),
    [
      [0, "implementation", "completed", undefined],
      [1, "acceptance", "failed", "RESULT_TOO_LARGE"],
      [2, "repair", "failed", "PROVIDER_EXECUTION_FAILED"],
      [3, "exploration", "failed", "PROVIDER_UNAVAILABLE"],
    ],
  );
  assert.deepEqual(
    verifyRuns.listEvents(workflowRun.id)
      .filter((event) => event.kind.startsWith("agent_call_"))
      .map((event) => event.kind),
    [
      "agent_call_started",
      "agent_call_running",
      "agent_call_completed",
      "agent_call_started",
      "agent_call_running",
      "agent_call_failed",
      "agent_call_started",
      "agent_call_running",
      "agent_call_failed",
      "agent_call_started",
      "agent_call_failed",
    ],
  );
  verifyRuns.close();

  const localAgents = new LocalAgentStore(config.stateDir);
  assert.equal(
    localAgents.list({ workspaceRoot }).filter((record) => record.status === "error").length,
    2,
  );
  localAgents.close();
} finally {
  await rm(root, { recursive: true, force: true });
}

async function schedule(
  runner: LocalAgentSessionRunner,
  input: Parameters<LocalAgentSessionRunner["start"]>[0],
): Promise<ScheduledLocalAgentRun> {
  let scheduled: ScheduledLocalAgentRun | undefined;
  await runner.start(input, {
    kind: "in_process",
    schedule(run) {
      scheduled = run;
    },
  });
  if (!scheduled) throw new Error("Expected a scheduled agent run.");
  return scheduled;
}
