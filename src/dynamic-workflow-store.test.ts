import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DynamicWorkflowStore } from "./dynamic-workflow-store.js";
import { buildControlledDynamicWorkflow } from "./dynamic-workflow.js";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { WorkflowRunStore } from "./workflow-run-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-dynamic-workflow-test-"));
try {
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  const control = new WorkflowControlPlane(stateDir);
  const product = control.createProductLine({
    slug: "dynamic-workflow",
    name: "Dynamic Workflow",
    workspaceId: "workspace-1",
    workspaceRoot,
  });
  const goal = control.createGoal(product.id, {
    objective: "Persist a bounded stage plan",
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
    outcome: "Controlled workflow",
    status: "active",
  });
  const plan = control.putPlan(milestone.id, 0, {
    title: "Dynamic plan",
    scopeIn: [],
    scopeOut: [],
    validation: [],
    risks: [],
    status: "active",
    steps: [{ step: "Implement", status: "in_progress" }],
  });
  const task = control.createTask({ planId: plan.id, title: "Implement workflow" });
  const session = control.startWorkSession({
    taskId: task.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "direct",
  });
  control.close();

  const runs = new WorkflowRunStore(stateDir);
  const run = runs.createOrResume({
    taskId: task.id,
    workSessionId: session.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    requestedRoute: "direct",
    baseline: new Map(),
  });
  runs.close();

  const workflow = buildControlledDynamicWorkflow({
    intent: "implement",
    requestedRoute: "direct",
    taskContent: task.title,
  });
  const store = new DynamicWorkflowStore(stateDir);
  const created = store.createOrGet(run.id, workflow);
  assert.equal(created.revision, 1);
  assert.throws(
    () => store.updateStage({
      runId: run.id,
      kind: "implement",
      status: "running",
      executor: "codex",
    }),
    /not allowed/,
  );
  const running = store.updateStage({
    runId: run.id,
    kind: "implement",
    status: "running",
    executor: "devspace",
  });
  assert.equal(running.revision, 2);
  store.updateStage({
    runId: run.id,
    kind: "implement",
    status: "completed",
    executor: "devspace",
  });
  store.updateStage({
    runId: run.id,
    kind: "repair",
    status: "running",
    executor: "devspace",
  });
  store.updateStage({
    runId: run.id,
    kind: "repair",
    status: "completed",
    executor: "devspace",
  });
  assert.throws(
    () => store.updateStage({
      runId: run.id,
      kind: "repair",
      status: "running",
      executor: "devspace",
    }),
    /exceeded maxAttempts=1/,
  );
  assert.throws(
    () => store.replan(run.id, workflow),
    /cannot be replanned after stage execution starts/,
  );
  store.close();

  const reopened = new DynamicWorkflowStore(stateDir);
  assert.equal(
    reopened.get(run.id)?.workflow.stages.find((stage) => stage.kind === "implement")?.status,
    "completed",
  );
  reopened.close();
} finally {
  await rm(root, { recursive: true, force: true });
}
