import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { snapshotWorkspaceChanges } from "./delegated-acceptance.js";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import { ensureWorkflowRun, finishWorkflowTask } from "./workflow-finalizer.js";
import { WorkflowRunStore } from "./workflow-run-store.js";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "devspace-workflow-finalizer-test-"));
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
    slug: "finalizer",
    name: "Finalizer",
    workspaceId: "workspace-1",
    workspaceRoot,
  });
  const goal = control.createGoal(product.id, {
    objective: "Finish tasks consistently",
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
    outcome: "Unified finish",
    status: "active",
  });
  const plan = control.putPlan(milestone.id, 0, {
    title: "Finish plan",
    scopeIn: [],
    scopeOut: [],
    validation: [],
    risks: [],
    status: "active",
    steps: [{ step: "Pass", status: "in_progress" }, { step: "Needs fix", status: "pending" }],
  });

  const passTask = control.createTask({ planId: plan.id, title: "Passing task" });
  const passSession = control.startWorkSession({
    taskId: passTask.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "direct",
  });
  await ensureWorkflowRun({
    stateDir,
    session: passSession,
    baseline: await snapshotWorkspaceChanges(workspaceRoot),
    actualRoute: "direct",
  });
  await writeFile(join(workspaceRoot, "feature.txt"), "implemented\n");
  const passed = await finishWorkflowTask({
    stateDir,
    workspaceId: "workspace-1",
    workspaceRoot,
    workSessionId: passSession.id,
    verdict: "PASS",
    summary: "Focused implementation passed.",
    checks: ["feature content inspected"],
    evidence: ["feature.txt contains implemented"],
    autoCommitAccepted: true,
  });
  assert.equal(passed.verdict, "PASS");
  assert.deepEqual(passed.changedFiles, ["feature.txt"]);
  assert.equal(passed.commit?.committed, true);
  assert.equal(passed.taskCompleted, true);
  assert.equal(control.getTaskContext(passTask.id).task.status, "completed");
  assert.equal(control.getTaskContext(passTask.id).session?.status, "closed");
  assert.equal((await readFile(join(workspaceRoot, "feature.txt"), "utf8")), "implemented\n");
  assert.deepEqual(
    (await git(workspaceRoot, ["show", "--pretty=format:", "--name-only", "HEAD"]))
      .trim()
      .split("\n")
      .sort(),
    ["feature.txt", passed.reportPath].sort(),
  );

  const failTask = control.createTask({ planId: plan.id, title: "Needs fix task" });
  const failSession = control.startWorkSession({
    taskId: failTask.id,
    workspaceId: "workspace-1",
    workspaceRoot,
    implementationRoute: "direct",
  });
  await ensureWorkflowRun({
    stateDir,
    session: failSession,
    baseline: await snapshotWorkspaceChanges(workspaceRoot),
    actualRoute: "direct",
  });
  await writeFile(join(workspaceRoot, "unfinished.txt"), "unfinished\n");
  const headBeforeFailure = (await git(workspaceRoot, ["rev-parse", "HEAD"])).trim();
  const failed = await finishWorkflowTask({
    stateDir,
    workspaceId: "workspace-1",
    workspaceRoot,
    workSessionId: failSession.id,
    verdict: "NEEDS_FIX",
    summary: "Verification found an incomplete behavior.",
    checks: ["focused check failed"],
    issues: ["Expected complete behavior."],
    autoCommitAccepted: true,
  });
  assert.equal(failed.verdict, "NEEDS_FIX");
  assert.equal(failed.commit, undefined);
  assert.equal(failed.taskCompleted, false);
  assert.equal((await git(workspaceRoot, ["rev-parse", "HEAD"])).trim(), headBeforeFailure);
  assert.equal(control.getTaskContext(failTask.id).task.status, "active");
  assert.equal(control.getTaskContext(failTask.id).session?.status, "active");
  const store = new WorkflowRunStore(stateDir);
  assert.equal(store.getByWorkSession(failSession.id)?.status, "failed");
  store.close();
  control.close();
} finally {
  await rm(root, { recursive: true, force: true });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return result.stdout;
}
