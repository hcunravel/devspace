import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessCodexWorkflowBudget } from "./codex-quota.js";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { WorkflowQuotaBudgetStore } from "./workflow-quota-budget-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-quota-budget-store-test-"));
try {
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  const control = new WorkflowControlPlane(stateDir);
  const product = control.createProductLine({
    slug: "quota-budget",
    name: "Quota Budget",
    workspaceId: "workspace-1",
    workspaceRoot,
  });
  const goal = control.createGoal(product.id, {
    objective: "Reserve completion quota",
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
    outcome: "Persisted budget",
    status: "active",
  });
  const plan = control.putPlan(milestone.id, 0, {
    title: "Budget plan",
    scopeIn: [],
    scopeOut: [],
    validation: [],
    risks: [],
    status: "active",
    steps: [{ step: "Implement", status: "in_progress" }],
  });
  const task = control.createTask({ planId: plan.id, title: "Budgeted task" });
  const session = control.startWorkSession({
    taskId: task.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "delegated",
  });
  control.close();

  const assessment = assessCodexWorkflowBudget({
    snapshot: {
      primary: { usedPercent: 5, windowDurationMins: 300 },
      secondary: { usedPercent: 5, windowDurationMins: 10_080 },
    },
    taskContent: "Update one documentation paragraph.",
    model: "gpt-5.6-luna",
    thinking: "low",
  });
  const store = new WorkflowQuotaBudgetStore(stateDir);
  const created = store.put({
    taskId: task.id,
    workSessionId: session.id,
    assessment,
  });
  assert.equal(created.status, "ready");
  assert.equal(created.assessment.budget.acceptance.model, "gpt-5.6-luna");
  assert.equal(store.setStatus(task.id, "completed").status, "completed");
  store.close();

  const reopened = new WorkflowQuotaBudgetStore(stateDir);
  assert.equal(reopened.get(task.id)?.workSessionId, session.id);
  assert.equal(reopened.get(task.id)?.status, "completed");
  reopened.close();
} finally {
  await rm(root, { recursive: true, force: true });
}
