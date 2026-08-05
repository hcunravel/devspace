import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "./db/client.js";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { WorkflowRunStore } from "./workflow-run-store.js";
import { WorkflowError } from "./workflow-errors.js";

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
  const atomicTask = control.createTask({ planId: plan.id, title: "Atomic call ledger" });
  const session = control.startWorkSession({
    taskId: task.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "adaptive",
  });
  const atomicSession = control.startWorkSession({
    taskId: atomicTask.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "delegated",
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
  const firstCall = store.startAgentCall({
    workflowRunId: created.id,
    localRunId: "local-run-1",
    purpose: "implementation",
    provider: "codex",
    profileName: "codex-worker",
    model: "gpt-test",
    thinking: "high",
    maxCalls: 2,
  });
  assert.equal(firstCall.callIndex, 0);
  store.bindAgentCall(firstCall.localRunId, "agent-1");
  store.markAgentCallRunning(firstCall.localRunId, "agent-1");
  const completedCall = store.completeAgentCall(firstCall.localRunId, {
    resultBytes: 128,
    maxResultBytes: 1024,
  });
  assert.equal(completedCall.status, "completed");
  assert.equal(completedCall.resultBytes, 128);

  const secondCall = store.startAgentCall({
    workflowRunId: created.id,
    localRunId: "local-run-2",
    purpose: "acceptance",
    provider: "codex",
    profileName: "codex-qa-tester",
    maxCalls: 2,
  });
  store.markAgentCallRunning(secondCall.localRunId, "agent-2");
  store.failAgentCall(secondCall.localRunId, {
    code: "CONNECTION_RESET",
    message: "connection reset",
    retryable: true,
    recoveryAction: "RETRY",
  });
  assert.throws(
    () => store.startAgentCall({
      workflowRunId: created.id,
      localRunId: "local-run-overflow",
      purpose: "repair",
      provider: "codex",
      profileName: "codex-worker",
      maxCalls: 2,
    }),
    (error: unknown) =>
      error instanceof WorkflowError
      && error.code === "AGENT_CALL_LIMIT"
      && error.details?.callsUsed === 2,
  );
  assert.deepEqual(
    store.listAgentCalls(created.id).map((call) => call.status),
    ["completed", "failed"],
  );

  store.transition(created.id, "accepting", { payload: { verdict: "PASS" } });
  store.transition(created.id, "accepted", { acceptancePath: "reports/acceptance.md" });
  assert.throws(
    () => store.startAgentCall({
      workflowRunId: created.id,
      localRunId: "local-run-after-acceptance",
      purpose: "exploration",
      provider: "codex",
      profileName: "codex-explorer",
      maxCalls: 8,
    }),
    (error: unknown) =>
      error instanceof WorkflowError
      && error.code === "SCOPE_CONFLICT",
  );
  const committed = store.transition(created.id, "committed", { commitSha: "abc123" });
  assert.equal(committed.status, "committed");
  assert.equal(committed.acceptancePath, "reports/acceptance.md");
  assert.equal(committed.commitSha, "abc123");
  assert.deepEqual(
    store.listEvents(created.id).map((event) => event.kind),
    [
      "run_started",
      "route_selected",
      "agent_call_started",
      "agent_call_running",
      "agent_call_completed",
      "agent_call_started",
      "agent_call_running",
      "agent_call_failed",
      "status_accepting",
      "status_accepted",
      "status_committed",
    ],
  );
  assert.throws(() => store.transition(created.id, "active"), /Invalid Workflow Run transition/);
  store.close();

  const atomicStore = new WorkflowRunStore(stateDir);
  const atomicRun = atomicStore.createOrResume({
    taskId: atomicTask.id,
    workSessionId: atomicSession.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    requestedRoute: "delegated",
    baseline: new Map(),
  });
  const triggerDb = openDatabase(stateDir);
  try {
    triggerDb.sqlite.exec(`
      create trigger reject_managed_agent_start
      before insert on workflow_run_events
      when new.kind = 'agent_call_started'
      begin
        select raise(abort, 'reject managed agent start');
      end;
    `);
    assert.throws(() => atomicStore.startAgentCall({
      workflowRunId: atomicRun.id,
      localRunId: "atomic-local-1",
      purpose: "implementation",
      provider: "codex",
      profileName: "codex-worker",
      maxCalls: 8,
    }), /reject managed agent start/);
    assert.deepEqual(atomicStore.listAgentCalls(atomicRun.id), []);
    triggerDb.sqlite.exec("drop trigger reject_managed_agent_start");

    const atomicCall = atomicStore.startAgentCall({
      workflowRunId: atomicRun.id,
      localRunId: "atomic-local-1",
      purpose: "implementation",
      provider: "codex",
      profileName: "codex-worker",
      maxCalls: 8,
    });
    atomicStore.markAgentCallRunning(atomicCall.localRunId, "atomic-agent");
    triggerDb.sqlite.exec(`
      create trigger reject_managed_agent_complete
      before insert on workflow_run_events
      when new.kind = 'agent_call_completed'
      begin
        select raise(abort, 'reject managed agent complete');
      end;
    `);
    assert.throws(
      () => atomicStore.completeAgentCall(atomicCall.localRunId, {
        resultBytes: 128,
        maxResultBytes: 1024,
      }),
      /reject managed agent complete/,
    );
    assert.equal(
      atomicStore.getAgentCallByLocalRunId(atomicCall.localRunId)?.status,
      "running",
    );
    assert.equal(
      atomicStore.getAgentCallByLocalRunId(atomicCall.localRunId)?.resultBytes,
      undefined,
    );
    triggerDb.sqlite.exec("drop trigger reject_managed_agent_complete");

    triggerDb.sqlite.exec(`
      create trigger reject_managed_agent_failure
      before insert on workflow_run_events
      when new.kind = 'agent_call_failed'
      begin
        select raise(abort, 'reject managed agent failure');
      end;
    `);
    assert.throws(
      () => atomicStore.failAgentCall(atomicCall.localRunId, {
        code: "PROVIDER_EXECUTION_FAILED",
        message: "provider failed",
        retryable: false,
        recoveryAction: "MANUAL_REVIEW",
      }),
      /reject managed agent failure/,
    );
    assert.equal(
      atomicStore.getAgentCallByLocalRunId(atomicCall.localRunId)?.status,
      "running",
    );
    triggerDb.sqlite.exec("drop trigger reject_managed_agent_failure");

    assert.throws(
      () => atomicStore.completeAgentCall(atomicCall.localRunId, {
        resultBytes: 1025,
        maxResultBytes: 1024,
      }),
      (error: unknown) =>
        error instanceof WorkflowError
        && error.code === "RESULT_TOO_LARGE",
    );
    assert.equal(
      atomicStore.getAgentCallByLocalRunId(atomicCall.localRunId)?.status,
      "running",
    );
  } finally {
    triggerDb.close();
    atomicStore.close();
  }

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
