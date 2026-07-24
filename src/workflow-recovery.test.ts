import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { assessCodexWorkflowBudget } from "./codex-quota.js";
import { snapshotWorkspaceChanges } from "./delegated-acceptance.js";
import { DynamicWorkflowStore } from "./dynamic-workflow-store.js";
import { buildControlledDynamicWorkflow } from "./dynamic-workflow.js";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { ensureWorkflowRun } from "./workflow-finalizer.js";
import { WorkflowQuotaBudgetStore } from "./workflow-quota-budget-store.js";
import { buildWorkflowRecoveryCapsule } from "./workflow-recovery.js";
import { WorkflowRunStore } from "./workflow-run-store.js";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "devspace-workflow-recovery-test-"));
try {
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  await git(workspaceRoot, ["init"]);
  await git(workspaceRoot, ["config", "user.email", "test@example.com"]);
  await git(workspaceRoot, ["config", "user.name", "DevSpace Test"]);
  await writeFile(join(workspaceRoot, "README.md"), "baseline\n");
  await git(workspaceRoot, ["add", "README.md"]);
  await git(workspaceRoot, ["commit", "-m", "test: baseline"]);

  const control = new WorkflowControlPlane(stateDir);
  const product = control.createProductLine({
    slug: "recovery",
    name: "Recovery",
    workspaceId: "workspace-1",
    workspaceRoot,
  });
  const goal = control.createGoal(product.id, {
    objective: "Resume without rescanning",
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
    outcome: "Recovery capsule",
    status: "active",
  });
  const plan = control.putPlan(milestone.id, 0, {
    title: "Recovery plan",
    scopeIn: [],
    scopeOut: [],
    validation: [],
    risks: [],
    status: "active",
    steps: [{ step: "Implement", status: "in_progress" }],
  });
  const task = control.createTask({ planId: plan.id, title: "Recoverable task" });
  const session = control.startWorkSession({
    taskId: task.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "delegated",
  });
  control.close();

  const run = await ensureWorkflowRun({
    stateDir,
    session,
    baseline: await snapshotWorkspaceChanges(workspaceRoot),
    actualRoute: "delegated",
  });
  const workflows = new DynamicWorkflowStore(stateDir);
  workflows.createOrGet(run.id, buildControlledDynamicWorkflow({
    intent: "implement",
    requestedRoute: "delegated",
    taskContent: task.title,
  }));
  workflows.updateStage({
    runId: run.id,
    kind: "inspect",
    status: "completed",
    executor: "devspace",
  });
  workflows.close();
  await writeFile(join(workspaceRoot, "feature.ts"), "export const value = 1;\n");
  const assessment = assessCodexWorkflowBudget({
    snapshot: {
      primary: { usedPercent: 5, windowDurationMins: 300 },
      secondary: { usedPercent: 5, windowDurationMins: 10_080 },
    },
    taskContent: "Change src/feature.ts.",
    model: "gpt-5.6-terra",
    thinking: "medium",
  });
  const budgets = new WorkflowQuotaBudgetStore(stateDir);
  budgets.put({ taskId: task.id, workSessionId: session.id, assessment });
  budgets.close();
  const runs = new WorkflowRunStore(stateDir);
  runs.appendEvent(run.id, "quota_budget_assessed", assessment);
  runs.appendEvent(run.id, "agent_scheduled", {
    agentId: "agent-1",
    model: "gpt-5.6-terra",
  });
  runs.appendEvent(run.id, "implementation_finished", { status: "completed" });
  runs.close();

  const capsule = await buildWorkflowRecoveryCapsule({
    stateDir,
    workSessionId: session.id,
  });
  assert.equal(capsule.task.id, task.id);
  assert.equal(capsule.run?.id, run.id);
  assert.equal(capsule.quota?.verdict, "READY");
  assert.equal(capsule.dynamicWorkflow?.status, "active");
  assert.equal(capsule.dynamicWorkflow?.currentStage, "implement");
  assert.deepEqual(capsule.workspace.changedFiles, ["feature.ts"]);
  assert.equal(capsule.nextAction.action, "SHOW_SUBAGENT");
  assert.match(capsule.timeline.map((entry) => entry.summary).join("\n"), /Quota budget: READY/);
  assert.doesNotMatch(JSON.stringify(capsule.timeline), /export const value/);

  const failedRuns = new WorkflowRunStore(stateDir);
  failedRuns.transition(run.id, "failed", {
    payload: { stage: "acceptance", errorCode: "ACCEPTANCE_FAILED" },
  });
  failedRuns.close();
  const failedCapsule = await buildWorkflowRecoveryCapsule({
    stateDir,
    workSessionId: session.id,
  });
  assert.equal(failedCapsule.nextAction.action, "REVIEW_AND_REPAIR");
  assert.match(failedCapsule.lastEvent?.summary ?? "", /Run failed/);
} finally {
  await rm(root, { recursive: true, force: true });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return result.stdout;
}
