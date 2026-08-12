import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { WorkflowStateStore } from "./workflow-state-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-control-plane-test-"));
try {
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  const control = new WorkflowControlPlane(stateDir);
  const unmatchedDiscussion = control.prepareWork({
    workspaceId: "ws_1",
    workspaceRoot,
    request: "先了解这个项目的架构",
    intent: "discuss",
  });
  assert.equal(unmatchedDiscussion.outcome, "discussion");
  assert.equal(control.listProductLines().length, 0);
  const proposed = control.prepareWork({ workspaceId: "ws_1", workspaceRoot, request: "建立健康管理系统", result: "建立健康管理系统", intent: "implement" });
  assert.equal(proposed.outcome, "confirmation_required");
  assert.match(proposed.proposal?.slug ?? "", /^product-/);
  assert.equal(control.listProductLines().length, 0);
  const productLine = control.createProductLine({ slug: "Trading Desk", name: "Trading", workspaceId: "ws_1", workspaceRoot });
  assert.equal(productLine.slug, "trading-desk");
  assert.equal(control.listProductLines().length, 1);
  const goal = control.createGoal(productLine.id, {
    objective: "Deliver deterministic decisions", scopeIn: [], scopeOut: [], successCriteria: ["accepted"],
    verification: [], stopConditions: [], status: "active",
  });
  assert.throws(() => control.createGoal(productLine.id, {
    objective: "conflict", scopeIn: [], scopeOut: [], successCriteria: [], verification: [], stopConditions: [], status: "active",
  }), /active Goal/);
  control.createGoal(productLine.id, {
    objective: "historical", scopeIn: [], scopeOut: [], successCriteria: [], verification: [], stopConditions: [], status: "archived",
  });
  assert.equal(control.listGoals(productLine.id).length, 2);
  const milestone = control.createMilestone({ productLineId: productLine.id, goalId: goal.id, title: "L4", outcome: "User acceptance", status: "active" });
  assert.throws(() => control.createMilestone({ productLineId: productLine.id, goalId: goal.id, title: "Other", outcome: "conflict", status: "active" }), /active Milestone/);
  const plan = control.putPlan(milestone.id, 0, {
    title: "Deliver L4", scopeIn: [], scopeOut: [], validation: ["npm test"], risks: [], status: "active",
    steps: [{ step: "Implement", status: "in_progress" }],
  });
  assert.throws(() => control.putPlan(milestone.id, 0, { ...plan, title: "stale" }), /revision conflict/);
  const task = control.createTask({ planId: plan.id, title: "Implement", planStepIds: [plan.steps[0]!.stepId!] });
  const misplacedLegacyTask = control.createTask({ planId: plan.id, title: "实现招聘雷达数据闭环", lineageStatus: "legacy" });
  const misplacedRequest = control.prepareWork({ workspaceId: "ws_1", workspaceRoot, request: "实现招聘雷达数据闭环", intent: "design" });
  assert.equal(misplacedRequest.outcome, "confirmation_required");
  control.updateTaskStatus(misplacedLegacyTask.id, misplacedLegacyTask.revision, "archived");

  const first = control.startWorkSession({ taskId: task.id, workspaceId: "ws_1", workspaceRoot });
  assert.equal(first.mode, "writer");
  assert.throws(() => control.startWorkSession({ taskId: task.id, workspaceId: "ws_1", workspaceRoot }), /active Writer/);
  control.startWorkSession({ taskId: task.id, workspaceId: "ws_1", workspaceRoot, mode: "read_only" });
  const checkpoint = control.handoffSession(first.id, { completed: ["implementation"], nextStep: "verify" });
  assert.equal(checkpoint.reason, "handoff");
  const prepared = control.prepareWork({ workspaceId: "ws_2", workspaceRoot, request: "继续上次的任务", intent: "implement" });
  assert.equal(prepared.outcome, "resumed");
  const resumed = prepared.context!;
  assert.equal(resumed.checkpoint?.id, checkpoint.id);
  assert.equal(resumed.task.id, task.id);
  assert.equal(resumed.productLine.id, productLine.id);
  assert.ok(resumed.session);
  assert.equal(resumed.session!.implementationRoute, "delegated");
  assert.throws(() => control.authorizeWorkspaceWrite("ws_2", resumed.session!.id), /requires delegated implementation/);
  control.authorizeWorkspaceWrite("ws_2", resumed.session!.id, "delegated");
  control.checkpointSession(resumed.session!.id, { completed: ["verified"] }, "acceptance_passed");
  assert.equal(control.getTaskContext(task.id).task.status, "active");
  control.completeTaskAfterCommit(resumed.session!.id, ["src/example.ts"]);
  assert.equal(control.getTaskContext(task.id).task.status, "completed");
  assert.equal(control.getTaskContext(task.id).session?.status, "closed");
  assert.equal(control.getPlanByMilestone(milestone.id)?.steps[0]?.status, "completed");
  const adaptiveTask = control.createTask({ planId: plan.id, title: "Adaptive implementation" });
  const adaptive = control.startWorkSession({
    taskId: adaptiveTask.id,
    workspaceId: "ws_3",
    workspaceRoot,
    implementationRoute: "adaptive",
  });
  control.authorizeWorkspaceWrite("ws_3", adaptive.id, "direct");
  control.authorizeWorkspaceWrite("ws_3", adaptive.id, "delegated");
  control.handoffSession(adaptive.id, { nextStep: "done" });
  const adaptiveTaskAfterHandoff = control.getTaskContext(adaptiveTask.id).task;
  control.updateTaskStatus(adaptiveTaskAfterHandoff.id, adaptiveTaskAfterHandoff.revision, "archived");
  const discussion = control.prepareWork({ workspaceId: "ws_1", workspaceRoot, request: "Trading 的长期方向是什么", intent: "discuss" });
  assert.equal(discussion.outcome, "discussion");
  const draft = control.prepareWork({ workspaceId: "ws_1", workspaceRoot, request: "为 Trading 增加风险复核面板", intent: "design" });
  assert.equal(draft.outcome, "drafted");
  assert.equal(draft.context?.session, undefined);
  control.createTask({ planId: plan.id, title: "并行方案" });
  control.createTask({ planId: plan.id, title: "并行方案" });
  const ambiguous = control.prepareWork({ workspaceId: "ws_1", workspaceRoot, request: "并行方案", intent: "design" });
  assert.equal(ambiguous.outcome, "ambiguous");
  assert.equal(ambiguous.candidates?.length, 2);
  const unrelated = control.prepareWork({
    workspaceId: "ws_1",
    workspaceRoot,
    request: "为招聘雷达实现 agent 数据闭环",
    intent: "design",
  });
  assert.equal(unrelated.outcome, "confirmation_required");
  control.close();

  const crossDomainControl = new WorkflowControlPlane(join(root, "cross-domain-state"));
  const aShareProduct = crossDomainControl.createProductLine({ slug: "a-share-v2", name: "A股 V2", workspaceId: "ws_as", workspaceRoot });
  const aShareGoal = crossDomainControl.createGoal(aShareProduct.id, {
    objective: "完成 A股 V2 数据与风险闭环", scopeIn: [], scopeOut: [], successCriteria: ["accepted"],
    verification: [], stopConditions: [], status: "active",
  });
  const aShareMilestone = crossDomainControl.createMilestone({
    productLineId: aShareProduct.id, goalId: aShareGoal.id, title: "A股 V2 Phase 1", outcome: "完成数据闭环", status: "active",
  });
  const aSharePlan = crossDomainControl.putPlan(aShareMilestone.id, 0, {
    title: "A股 V2 Phase 1", scopeIn: [], scopeOut: [], validation: [], risks: [], status: "active",
    steps: [{ step: "实现数据闭环", status: "in_progress" }],
  });
  const misplacedVerifiedTask = crossDomainControl.createTask({
    planId: aSharePlan.id,
    title: "英语口语训练的保存可靠性与复习闭环完成第一批优化",
    lineageStatus: "verified",
  });
  const aSharePreparation = crossDomainControl.prepareWork({
    workspaceId: "ws_as",
    workspaceRoot,
    request: "启动 A股 V2 Phase 1 数据闭环",
    intent: "implement",
  });
  assert.equal(aSharePreparation.outcome, "started");
  assert.notEqual(aSharePreparation.context?.task.id, misplacedVerifiedTask.id);
  assert.equal(crossDomainControl.getTaskContext(misplacedVerifiedTask.id).session, undefined);
  crossDomainControl.close();

  const legacyState = join(root, "legacy-state");
  const legacyWorkspace = join(root, "legacy-project");
  const legacyStore = new WorkflowStateStore(legacyState, legacyWorkspace);
  legacyStore.createGoal(() => ({ objective: "Legacy goal", scopeIn: [], scopeOut: [], successCriteria: [], verification: [], stopConditions: [], status: "active", revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  legacyStore.updatePlan(0, () => ({ title: "Legacy plan", scopeIn: [], scopeOut: [], validation: [], risks: [], status: "active", revision: 1, steps: [{ step: "Legacy", status: "pending" }], updatedAt: new Date().toISOString() }));
  legacyStore.close();
  const legacyControl = new WorkflowControlPlane(legacyState);
  const imported = legacyControl.migrateLegacyWorkspace("legacy-ws", legacyWorkspace);
  assert.match(imported?.name ?? "", /Legacy/);
  assert.equal(legacyControl.migrateLegacyWorkspace("legacy-ws", legacyWorkspace)?.id, imported?.id);
  assert.equal(legacyControl.openProductLine(imported!.id).plan?.title, "Legacy plan");
  legacyControl.close();
} finally {
  await rm(root, { recursive: true, force: true });
}
