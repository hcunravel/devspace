import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { WorkflowRunStore } from "./workflow-run-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-workflow-run-store-test-"));
try {
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  const control = new WorkflowControlPlane(stateDir);
  const product = control.createProductLine({
    slug: "run-ledger",
    name: "Run Ledger",
    workspaceId: "workspace-1",
    workspaceRoot,
  });
  const goal = control.createGoal(product.id, {
    objective: "Persist workflow runs",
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
    outcome: "Durable runs",
    status: "active",
  });
  const plan = control.putPlan(milestone.id, 0, {
    title: "Run plan",
    scopeIn: [],
    scopeOut: [],
    validation: [],
    risks: [],
    status: "active",
    steps: [{ step: "Implement", status: "in_progress" }],
  });
  const task = control.createTask({ planId: plan.id, title: "Implement ledger" });
  const session = control.startWorkSession({
    taskId: task.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "adaptive",
  });
  control.close();

  const store = new WorkflowRunStore(stateDir);
  const baseline = new Map([["existing.txt", "digest-before"]]);
  const created = store.createOrResume({
    taskId: task.id,
    workSessionId: session.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    requestedRoute: "adaptive",
    baseline,
  });
  assert.match(created.id, /^wrun_/);
  assert.deepEqual(Array.from(created.baseline), Array.from(baseline));
  assert.equal(store.createOrResume({
    taskId: task.id,
    workSessionId: session.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    requestedRoute: "adaptive",
    baseline: new Map(),
  }).id, created.id);

  const routed = store.setActualRoute(created.id, "direct");
  assert.equal(routed.actualRoute, "direct");
  store.transition(created.id, "accepting", { payload: { verdict: "PASS" } });
  store.transition(created.id, "accepted", { acceptancePath: "reports/acceptance.md" });
  const committed = store.transition(created.id, "committed", { commitSha: "abc123" });
  assert.equal(committed.status, "committed");
  assert.equal(committed.acceptancePath, "reports/acceptance.md");
  assert.equal(committed.commitSha, "abc123");
  assert.deepEqual(
    store.listEvents(created.id).map((event) => event.kind),
    ["run_started", "route_selected", "status_accepting", "status_accepted", "status_committed"],
  );
  assert.throws(() => store.transition(created.id, "active"), /Invalid Workflow Run transition/);
  store.close();

  const reopened = new WorkflowRunStore(stateDir);
  assert.equal(reopened.getByWorkSession(session.id)?.commitSha, "abc123");
  assert.deepEqual(
    Array.from(reopened.get(created.id)?.baseline ?? []),
    Array.from(baseline),
  );
  reopened.close();
} finally {
  await rm(root, { recursive: true, force: true });
}
