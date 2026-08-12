import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { WorkflowGoal, WorkflowPlan } from "./workflow-core.js";
import { workspaceStateKey } from "./workflow-state-store.js";

export type ProductLineStatus = "active" | "archived";
export type MilestoneStatus = "draft" | "active" | "blocked" | "completed" | "archived";
export type TaskStatus = "queued" | "active" | "blocked" | "completed" | "archived";
export type WorkSessionMode = "read_only" | "writer";
export type WorkSessionStatus = "active" | "checkpointed" | "handed_off" | "closed" | "expired";
export type ImplementationRoute = "direct" | "delegated" | "adaptive";
export type WorkspaceWritePurpose = "direct" | "delegated" | "commit";

export interface ProductLine {
  id: string; slug: string; name: string; description: string; status: ProductLineStatus;
  revision: number; createdAt: string; updatedAt: string;
}

export interface WorkflowGoalRecord extends WorkflowGoal { id: string; productLineId: string }
export interface Milestone {
  id: string; productLineId: string; goalId: string; title: string; outcome: string;
  acceptanceCriteria: string[]; status: MilestoneStatus; revision: number; createdAt: string; updatedAt: string;
}
export interface WorkflowPlanRecord extends WorkflowPlan { id: string; milestoneId: string }
export interface WorkflowTask {
  id: string; planId: string; title: string; scope: string[]; planStepIds: string[];
  lineageStatus: "legacy" | "verified"; status: TaskStatus; revision: number; createdAt: string; updatedAt: string;
}
export interface WorkSession {
  id: string; taskId: string; workspaceId: string; workspaceRoot: string; mode: WorkSessionMode;
  status: WorkSessionStatus; implementationRoute: ImplementationRoute; leaseExpiresAt?: string;
  revision: number; createdAt: string; updatedAt: string;
}
export interface CheckpointSummary {
  completed?: string[]; decisions?: string[]; remaining?: string[]; risks?: string[]; blockers?: string[]; nextStep?: string;
}
export interface WorkflowCheckpoint {
  id: string; taskId: string; workSessionId?: string; reason: string;
  deterministic: Record<string, unknown>; summary: CheckpointSummary; createdAt: string;
}
export interface WorkSessionContext {
  productLine: ProductLine; goal: WorkflowGoalRecord; milestone: Milestone; plan: WorkflowPlanRecord;
  task: WorkflowTask; session: WorkSession; checkpoint?: WorkflowCheckpoint;
}

export type WorkIntent = "discuss" | "design" | "implement";
export interface PrepareWorkInput {
  workspaceId: string;
  workspaceRoot: string;
  request: string;
  intent: WorkIntent;
  result?: string;
  boundaries?: string[];
  verification?: string[];
  implementationRoute?: ImplementationRoute;
}
export interface PrepareWorkResult {
  outcome: "discussion" | "resumed" | "drafted" | "started" | "ambiguous" | "confirmation_required";
  message: string;
  recoveryCard?: Record<string, unknown>;
  context?: Omit<WorkSessionContext, "session"> & { session?: WorkSession };
  candidates?: Array<{ productLineId: string; productLine: string; taskId?: string; task?: string; outcome?: string }>;
  proposal?: { slug: string; name: string; result: string; boundaries: string[]; verification: string[] };
}

const WRITER_LEASE_MS = 30 * 60 * 1000;

export class WorkflowControlPlane {
  private readonly database: DatabaseHandle;
  constructor(stateDir: string) { this.database = openDatabase(stateDir); }
  close(): void { this.database.close(); }

  createProductLine(input: { slug: string; name: string; description?: string; workspaceId?: string; workspaceRoot?: string }): ProductLine {
    const now = isoNow();
    const productLine: ProductLine = {
      id: `pl_${randomUUID()}`, slug: normalizeSlug(input.slug), name: input.name.trim(), description: input.description?.trim() ?? "",
      status: "active", revision: 1, createdAt: now, updatedAt: now,
    };
    if (!productLine.name) throw new Error("Product Line name is required.");
    const transaction = this.database.sqlite.transaction(() => {
      this.database.sqlite.prepare(
        "insert into product_lines (id, slug, name, description, status, revision, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(productLine.id, productLine.slug, productLine.name, productLine.description, productLine.status, 1, now, now);
      if (input.workspaceId && input.workspaceRoot) this.bindWorkspace(productLine.id, input.workspaceId, input.workspaceRoot, true);
      this.event(productLine.id, "product_line", productLine.id, "created", productLine);
    });
    transaction.immediate();
    return productLine;
  }

  listProductLines(): ProductLine[] {
    return (this.database.sqlite.prepare("select * from product_lines order by updated_at desc").all() as Row[]).map(readProductLine);
  }

  openProductLine(idOrSlug: string): { productLine: ProductLine; workspaces: Array<{ workspaceId: string; workspaceRoot: string; isDefault: boolean }>; goal?: WorkflowGoalRecord; milestone?: Milestone; plan?: WorkflowPlanRecord } {
    const row = this.database.sqlite.prepare("select * from product_lines where id = ? or slug = ?").get(idOrSlug, idOrSlug) as Row | undefined;
    if (!row) throw new Error(`Unknown Product Line: ${idOrSlug}`);
    const productLine = readProductLine(row);
    const goalRow = this.database.sqlite.prepare("select * from workflow_goals where product_line_id = ? and status = 'active'").get(productLine.id) as Row | undefined;
    const milestoneRow = this.database.sqlite.prepare("select * from workflow_milestones where product_line_id = ? and status = 'active'").get(productLine.id) as Row | undefined;
    const milestone = milestoneRow ? readMilestone(milestoneRow) : undefined;
    const planRow = milestone ? this.database.sqlite.prepare("select * from workflow_plans where milestone_id = ?").get(milestone.id) as Row | undefined : undefined;
    const bindings = this.database.sqlite.prepare("select * from product_line_workspaces where product_line_id = ? order by is_default desc, created_at").all(productLine.id) as Row[];
    return { productLine, workspaces: bindings.map((binding) => ({ workspaceId: String(binding.workspace_id), workspaceRoot: String(binding.workspace_root), isDefault: Number(binding.is_default) === 1 })), goal: goalRow ? readGoal(goalRow) : undefined, milestone, plan: planRow ? readPlan(planRow) : undefined };
  }

  prepareWork(input: PrepareWorkInput): PrepareWorkResult {
    const productLines = this.listProductLines().filter((candidate) => candidate.status === "active");
    const taskCandidates = this.workflowTaskCandidates(input.workspaceId, input.workspaceRoot, input.request);
    const selectedTask = selectUniqueCandidate(taskCandidates);
    if (selectedTask) {
      const context = this.getTaskContext(selectedTask.task.id);
      if (input.intent === "implement") {
        try {
          const resumed = this.resumeTask({ taskId: context.task.id, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, implementationRoute: input.implementationRoute ?? "delegated" });
          return { outcome: "resumed", message: `Resumed ${context.task.title}.`, context: resumed, recoveryCard: recoveryCard(resumed) };
        } catch (error) {
          if (/active Writer Session/.test(errorMessage(error))) {
            return { outcome: "confirmation_required", message: "This Task already has an active Writer Session. Continue read-only, hand it off, or explicitly take over after reconciliation.", context };
          }
          throw error;
        }
      }
      return { outcome: input.intent === "design" ? "drafted" : "discussion", message: `Matched ${context.task.title} without acquiring a Writer.`, context, recoveryCard: recoveryCard(context) };
    }
    if (taskCandidates.length > 1) {
      return { outcome: "ambiguous", message: "Multiple unfinished Tasks match this request.", candidates: taskCandidates.slice(0, 3).map(visibleCandidate) };
    }

    const productCandidates = productLines.map((productLine) => {
      const semantic = matchScore(input.request, `${productLine.name} ${productLine.slug} ${this.activeGoalRow(productLine.id)?.payload_json ?? ""}`);
      return {
        productLine,
        score: semantic + (
          semantic > 0 && this.productLineUsesWorkspace(productLine.id, input.workspaceId, input.workspaceRoot)
            ? 0.25
            : 0
        ),
      };
    }).sort((left, right) => right.score - left.score || right.productLine.updatedAt.localeCompare(left.productLine.updatedAt));
    const selectedProduct = selectUniqueCandidate(productCandidates);
    if (!selectedProduct) {
      if (input.intent === "discuss") {
        return {
          outcome: "discussion",
          message: "No durable workflow matched this discussion; no Product Line or Task was created.",
        };
      }
      if (productCandidates.length > 1 && productCandidates[0]!.score > 0) {
        return { outcome: "ambiguous", message: "Multiple Product Lines could own this result.", candidates: productCandidates.slice(0, 3).map(({ productLine }) => ({ productLineId: productLine.id, productLine: productLine.name })) };
      }
      const name = (input.result ?? input.request).trim().slice(0, 80);
      return {
        outcome: "confirmation_required",
        message: "This appears to be a new long-lived product direction. Confirm before creating a Product Line.",
        proposal: { slug: normalizeSlug(name), name, result: input.result ?? input.request, boundaries: input.boundaries ?? [], verification: input.verification ?? [] },
      };
    }

    const opened = this.openProductLine(selectedProduct.productLine.id);
    if (input.intent === "discuss") {
      return { outcome: "discussion", message: `Matched Product Line ${opened.productLine.name}; no Durable Task was created.`, recoveryCard: productRecoveryCard(opened) };
    }
    if (!opened.plan || !opened.milestone || !opened.goal) {
      return {
        outcome: "confirmation_required",
        message: `Product Line ${opened.productLine.name} has no active Goal, Milestone, and Plan. Confirm the long-term direction before work is activated.`,
        candidates: [{ productLineId: opened.productLine.id, productLine: opened.productLine.name }],
      };
    }
    const task = this.createTask({ planId: opened.plan.id, title: (input.result ?? input.request).trim().slice(0, 120), scope: [...(input.boundaries ?? []), ...(input.verification ?? []).map((item) => `Verify: ${item}`)] });
    if (input.intent === "design") {
      const context = this.getTaskContext(task.id);
      return { outcome: "drafted", message: `Saved a draft Task under ${opened.productLine.name}; no Writer was acquired.`, context, recoveryCard: recoveryCard(context) };
    }
    const context = this.resumeTask({ taskId: task.id, workspaceId: input.workspaceId, workspaceRoot: input.workspaceRoot, implementationRoute: input.implementationRoute ?? "delegated" });
    return { outcome: "started", message: `Started ${task.title}.`, context, recoveryCard: recoveryCard(context) };
  }

  createGoal(productLineId: string, input: Omit<WorkflowGoal, "revision" | "createdAt" | "updatedAt">): WorkflowGoalRecord {
    const now = isoNow();
    const goal: WorkflowGoalRecord = { id: `goal_${randomUUID()}`, productLineId, ...input, revision: 1, createdAt: now, updatedAt: now };
    const transaction = this.database.sqlite.transaction(() => {
      this.requireProductLine(productLineId);
      if (goal.status === "active" && this.activeGoalRow(productLineId)) throw new Error("An active Goal already exists for this Product Line.");
      this.insertGoal(goal);
      this.event(productLineId, "goal", goal.id, "created", goal);
    });
    transaction.immediate();
    return goal;
  }

  listGoals(productLineId: string): WorkflowGoalRecord[] {
    return (this.database.sqlite.prepare("select * from workflow_goals where product_line_id = ? order by created_at desc").all(productLineId) as Row[]).map(readGoal);
  }

  updateGoal(goalId: string, expectedRevision: number, input: Partial<Omit<WorkflowGoal, "revision" | "createdAt" | "updatedAt">>): WorkflowGoalRecord {
    const transaction = this.database.sqlite.transaction(() => {
      const current = this.requireGoal(goalId);
      if (current.revision !== expectedRevision) throw new Error("Goal revision conflict.");
      if (input.status === "active") {
        const active = this.activeGoalRow(current.productLineId);
        if (active && String(active.id) !== goalId) throw new Error("An active Goal already exists for this Product Line.");
      }
      const updated: WorkflowGoalRecord = { ...current, ...defined(input), revision: current.revision + 1, updatedAt: isoNow() };
      const result = this.database.sqlite.prepare("update workflow_goals set payload_json = ?, status = ?, revision = ?, updated_at = ? where id = ? and revision = ?")
        .run(JSON.stringify(goalPayload(updated)), updated.status, updated.revision, updated.updatedAt, goalId, expectedRevision);
      if (result.changes !== 1) throw new Error("Goal revision conflict.");
      this.event(current.productLineId, "goal", goalId, "updated", { revision: updated.revision, status: updated.status });
      return updated;
    });
    return transaction.immediate();
  }

  createMilestone(input: { productLineId: string; goalId: string; title: string; outcome: string; acceptanceCriteria?: string[]; status?: MilestoneStatus }): Milestone {
    const now = isoNow();
    const milestone: Milestone = { id: `ms_${randomUUID()}`, productLineId: input.productLineId, goalId: input.goalId,
      title: input.title.trim(), outcome: input.outcome.trim(), acceptanceCriteria: input.acceptanceCriteria ?? [], status: input.status ?? "draft",
      revision: 1, createdAt: now, updatedAt: now };
    const transaction = this.database.sqlite.transaction(() => {
      const goal = this.requireGoal(input.goalId);
      if (goal.productLineId !== input.productLineId) throw new Error("Goal does not belong to the Product Line.");
      if (milestone.status === "active" && this.activeMilestoneRow(input.productLineId)) throw new Error("An active Milestone already exists for this Product Line.");
      this.database.sqlite.prepare(`insert into workflow_milestones
        (id, product_line_id, goal_id, title, outcome, acceptance_json, status, revision, created_at, updated_at)
        values (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(milestone.id, milestone.productLineId, milestone.goalId, milestone.title, milestone.outcome, JSON.stringify(milestone.acceptanceCriteria), milestone.status, now, now);
      this.event(input.productLineId, "milestone", milestone.id, "created", milestone);
    });
    transaction.immediate();
    return milestone;
  }

  listMilestones(productLineId: string): Milestone[] {
    return (this.database.sqlite.prepare("select * from workflow_milestones where product_line_id = ? order by created_at desc").all(productLineId) as Row[]).map(readMilestone);
  }

  activateMilestone(milestoneId: string, expectedRevision: number): Milestone {
    const transaction = this.database.sqlite.transaction(() => {
      const current = this.requireMilestone(milestoneId);
      if (current.revision !== expectedRevision) throw new Error("Milestone revision conflict.");
      this.database.sqlite.prepare("update workflow_milestones set status = 'archived', revision = revision + 1, updated_at = ? where product_line_id = ? and status = 'active' and id <> ?")
        .run(isoNow(), current.productLineId, milestoneId);
      const now = isoNow();
      const result = this.database.sqlite.prepare("update workflow_milestones set status = 'active', revision = revision + 1, updated_at = ? where id = ? and revision = ?")
        .run(now, milestoneId, expectedRevision);
      if (result.changes !== 1) throw new Error("Milestone revision conflict.");
      this.event(current.productLineId, "milestone", milestoneId, "activated", {});
      return this.requireMilestone(milestoneId);
    });
    return transaction.immediate();
  }

  putPlan(milestoneId: string, expectedRevision: number, input: Omit<WorkflowPlan, "revision" | "updatedAt">): WorkflowPlanRecord {
    const transaction = this.database.sqlite.transaction(() => {
      const milestone = this.requireMilestone(milestoneId);
      const row = this.database.sqlite.prepare("select * from workflow_plans where milestone_id = ?").get(milestoneId) as Row | undefined;
      const revision = row ? Number(row.revision) : 0;
      if (revision !== expectedRevision) throw new Error(`Plan revision conflict: current revision is ${revision}.`);
      const now = isoNow();
      const previous = row ? readPlan(row) : undefined;
      const steps = input.steps.map((step) => ({
        ...step,
        stepId: step.stepId ?? previous?.steps.find((candidate) => candidate.step === step.step)?.stepId ?? `step_${randomUUID()}`,
      }));
      const plan: WorkflowPlanRecord = { id: row ? String(row.id) : `plan_${randomUUID()}`, milestoneId, ...input, steps, revision: revision + 1, updatedAt: now };
      this.database.sqlite.prepare(`insert into workflow_plans (id, milestone_id, payload_json, revision, created_at, updated_at)
        values (?, ?, ?, ?, ?, ?) on conflict(milestone_id) do update set payload_json = excluded.payload_json, revision = excluded.revision, updated_at = excluded.updated_at`)
        .run(plan.id, milestoneId, JSON.stringify(planPayload(plan)), plan.revision, row ? String(row.created_at) : now, now);
      this.event(milestone.productLineId, "plan", plan.id, "updated", { revision: plan.revision });
      return plan;
    });
    return transaction.immediate();
  }

  getPlanByMilestone(milestoneId: string): WorkflowPlanRecord | undefined {
    const row = this.database.sqlite.prepare("select * from workflow_plans where milestone_id = ?").get(milestoneId) as Row | undefined;
    return row ? readPlan(row) : undefined;
  }

  createTask(input: { planId: string; title: string; scope?: string[]; planStepIds?: string[]; lineageStatus?: "legacy" | "verified" }): WorkflowTask {
    const now = isoNow();
    const task: WorkflowTask = { id: `task_${randomUUID()}`, planId: input.planId, title: input.title.trim(), scope: input.scope ?? [],
      planStepIds: input.planStepIds ?? [], lineageStatus: input.lineageStatus ?? "verified", status: "queued", revision: 1, createdAt: now, updatedAt: now };
    this.requirePlan(input.planId);
    this.database.sqlite.prepare(`insert into workflow_tasks
      (id, plan_id, title, scope_json, plan_step_ids_json, lineage_status, status, revision, created_at, updated_at) values (?, ?, ?, ?, ?, ?, 'queued', 1, ?, ?)`)
      .run(task.id, task.planId, task.title, JSON.stringify(task.scope), JSON.stringify(task.planStepIds), task.lineageStatus, now, now);
    this.event(undefined, "task", task.id, "created", task);
    return task;
  }

  listTasks(planId: string): WorkflowTask[] {
    return (this.database.sqlite.prepare("select * from workflow_tasks where plan_id = ? order by created_at").all(planId) as Row[]).map(readTask);
  }

  updateTaskStatus(taskId: string, expectedRevision: number, status: TaskStatus): WorkflowTask {
    const transaction = this.database.sqlite.transaction(() => {
      const current = this.requireTask(taskId);
      if (current.revision !== expectedRevision) throw new Error("Task revision conflict.");
      this.expireLeases(taskId);
      if (status === "completed" && this.activeWriter(taskId)) throw new Error("Handoff or close the active Writer Session before completing the Task.");
      const now = isoNow();
      const result = this.database.sqlite.prepare("update workflow_tasks set status = ?, revision = revision + 1, updated_at = ? where id = ? and revision = ?")
        .run(status, now, taskId, expectedRevision);
      if (result.changes !== 1) throw new Error("Task revision conflict.");
      if (status === "completed" && current.planStepIds.length > 0) {
        const plan = this.requirePlan(current.planId);
        const steps = plan.steps.map((step) => current.planStepIds.includes(step.stepId ?? "") ? { ...step, status: "completed" as const } : step);
        const updatedPlan = { ...plan, steps, revision: plan.revision + 1, updatedAt: now };
        const planResult = this.database.sqlite.prepare("update workflow_plans set payload_json = ?, revision = ?, updated_at = ? where id = ? and revision = ?")
          .run(JSON.stringify(planPayload(updatedPlan)), updatedPlan.revision, now, plan.id, plan.revision);
        if (planResult.changes !== 1) throw new Error("Plan revision conflict while completing Task steps.");
      }
      this.event(undefined, "task", taskId, "status_changed", { status });
      return this.requireTask(taskId);
    });
    return transaction.immediate();
  }

  startWorkSession(input: { taskId: string; workspaceId: string; workspaceRoot: string; mode?: WorkSessionMode; implementationRoute?: ImplementationRoute }): WorkSession {
    const transaction = this.database.sqlite.transaction(() => {
      this.requireTask(input.taskId);
      this.expireLeases(input.taskId);
      const mode = input.mode ?? "writer";
      if (mode === "writer" && this.activeWriter(input.taskId)) throw new Error("Task already has an active Writer Session. Handoff or wait for lease expiry before resuming.");
      const now = isoNow();
      const session: WorkSession = { id: `wsn_${randomUUID()}`, taskId: input.taskId, workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot, mode, status: "active", implementationRoute: input.implementationRoute ?? "direct",
        leaseExpiresAt: mode === "writer" ? leaseExpiry() : undefined,
        revision: 1, createdAt: now, updatedAt: now };
      this.insertSession(session);
      this.database.sqlite.prepare("update workflow_tasks set status = 'active', revision = revision + 1, updated_at = ? where id = ? and status = 'queued'").run(now, input.taskId);
      this.event(undefined, "work_session", session.id, "started", { taskId: input.taskId, mode });
      return session;
    });
    return transaction.immediate();
  }

  resumeTask(input: { taskId: string; workspaceId: string; workspaceRoot: string; implementationRoute?: ImplementationRoute }): WorkSessionContext {
    const session = this.startWorkSession({ ...input, mode: "writer" });
    return this.getSessionContext(session.id);
  }

  getSessionContext(workSessionId: string): WorkSessionContext {
    const session = this.requireSession(workSessionId);
    const task = this.requireTask(session.taskId);
    const plan = this.requirePlan(task.planId);
    const milestone = this.requireMilestone(plan.milestoneId);
    const goal = this.requireGoal(milestone.goalId);
    const productLine = this.requireProductLine(milestone.productLineId);
    const checkpointRow = this.database.sqlite.prepare("select * from workflow_checkpoints where task_id = ? order by created_at desc limit 1").get(task.id) as Row | undefined;
    return { productLine, goal, milestone, plan, task, session, checkpoint: checkpointRow ? readCheckpoint(checkpointRow) : undefined };
  }

  getTaskContext(taskId: string): Omit<WorkSessionContext, "session"> & { session?: WorkSession } {
    const task = this.requireTask(taskId);
    const plan = this.requirePlan(task.planId);
    const milestone = this.requireMilestone(plan.milestoneId);
    const goal = this.requireGoal(milestone.goalId);
    const productLine = this.requireProductLine(milestone.productLineId);
    const checkpointRow = this.database.sqlite.prepare("select * from workflow_checkpoints where task_id = ? order by created_at desc limit 1").get(task.id) as Row | undefined;
    const sessionRow = this.database.sqlite.prepare("select * from workflow_work_sessions where task_id = ? order by updated_at desc limit 1").get(task.id) as Row | undefined;
    return { productLine, goal, milestone, plan, task, session: sessionRow ? readSession(sessionRow) : undefined, checkpoint: checkpointRow ? readCheckpoint(checkpointRow) : undefined };
  }

  checkpointSession(workSessionId: string, summary: CheckpointSummary = {}, reason = "explicit"): WorkflowCheckpoint {
    const transaction = this.database.sqlite.transaction(() => {
      const session = this.requireSession(workSessionId);
      if (session.status !== "active") throw new Error("Only an active Session can be checkpointed.");
      const checkpoint = this.createCheckpoint(session, reason, summary);
      if (session.mode === "writer") {
        const now = isoNow();
        this.database.sqlite.prepare("update workflow_work_sessions set lease_expires_at = ?, revision = revision + 1, updated_at = ? where id = ?")
          .run(leaseExpiry(), now, workSessionId);
      }
      this.event(undefined, "work_session", workSessionId, "checkpointed", { checkpointId: checkpoint.id, reason });
      return checkpoint;
    });
    return transaction.immediate();
  }

  handoffSession(workSessionId: string, summary: CheckpointSummary = {}): WorkflowCheckpoint {
    const transaction = this.database.sqlite.transaction(() => {
      const session = this.requireSession(workSessionId);
      if (session.status !== "active" && session.status !== "checkpointed") throw new Error("Only an active or checkpointed Session can be handed off.");
      const checkpoint = this.createCheckpoint(session, "handoff", summary);
      this.database.sqlite.prepare("update workflow_work_sessions set status = 'handed_off', lease_expires_at = null, revision = revision + 1, updated_at = ? where id = ?")
        .run(isoNow(), workSessionId);
      this.event(undefined, "work_session", workSessionId, "handed_off", { checkpointId: checkpoint.id });
      return checkpoint;
    });
    return transaction.immediate();
  }

  closeWorkSession(workSessionId: string, summary: CheckpointSummary = {}): WorkflowCheckpoint {
    const transaction = this.database.sqlite.transaction(() => {
      const session = this.requireSession(workSessionId);
      const checkpoint = this.createCheckpoint(session, "close", summary);
      this.database.sqlite.prepare("update workflow_work_sessions set status = 'closed', lease_expires_at = null, revision = revision + 1, updated_at = ? where id = ?")
        .run(isoNow(), workSessionId);
      return checkpoint;
    });
    return transaction.immediate();
  }

  assertWriter(workSessionId: string, workspaceId: string): WorkSession {
    const transaction = this.database.sqlite.transaction(() => {
      const session = this.requireSession(workSessionId);
      if (session.workspaceId !== workspaceId) throw new Error("Work Session does not belong to this Workspace.");
      if (session.mode !== "writer" || session.status !== "active") throw new Error("An active Writer Session is required.");
      if (!session.leaseExpiresAt || Date.parse(session.leaseExpiresAt) <= Date.now()) {
        this.database.sqlite.prepare("update workflow_work_sessions set status = 'expired', lease_expires_at = null, revision = revision + 1, updated_at = ? where id = ?").run(isoNow(), workSessionId);
        throw new Error("Writer lease expired. Call resume_task to take over safely.");
      }
      const expires = leaseExpiry();
      this.database.sqlite.prepare("update workflow_work_sessions set lease_expires_at = ?, revision = revision + 1, updated_at = ? where id = ?").run(expires, isoNow(), workSessionId);
      return { ...session, leaseExpiresAt: expires, revision: session.revision + 1 };
    });
    return transaction.immediate();
  }

  authorizeWorkspaceWrite(workspaceId: string, workSessionId?: string, purpose: WorkspaceWritePurpose = "direct"): WorkSession | undefined {
    const rows = this.database.sqlite.prepare(
      "select * from workflow_work_sessions where workspace_id = ? and mode = 'writer' and status = 'active' order by updated_at desc",
    ).all(workspaceId) as Row[];
    const live = rows.filter((row) => row.lease_expires_at && Date.parse(String(row.lease_expires_at)) > Date.now());
    if (rows.length > 0 && live.length === 0 && !workSessionId) throw new Error("The Workspace writer lease expired. Call resume_task before further writes.");
    if (live.length === 0) return workSessionId ? this.assertWritePurpose(this.assertWriter(workSessionId, workspaceId), purpose) : undefined;
    if (!workSessionId) throw new Error("This Workspace has an active workflow Writer. Pass its workSessionId for write operations.");
    if (!live.some((row) => String(row.id) === workSessionId)) throw new Error("Another Work Session owns the Workspace writer lease.");
    return this.assertWritePurpose(this.assertWriter(workSessionId, workspaceId), purpose);
  }

  completeTaskAfterCommit(workSessionId: string, committedFiles: string[]): WorkflowTask {
    const transaction = this.database.sqlite.transaction(() => {
      const session = this.requireSession(workSessionId);
      if (session.mode !== "writer" || session.status !== "active") throw new Error("An active Writer Session is required to complete a committed Task.");
      const checkpoint = this.createCheckpoint(session, "commit", { completed: committedFiles, nextStep: "Task committed and closed." });
      const now = isoNow();
      this.database.sqlite.prepare("update workflow_work_sessions set status = 'closed', lease_expires_at = null, revision = revision + 1, updated_at = ? where id = ?")
        .run(now, workSessionId);
      const task = this.requireTask(session.taskId);
      const completed = this.updateTaskStatus(task.id, task.revision, "completed");
      this.event(undefined, "work_session", workSessionId, "committed", { checkpointId: checkpoint.id, files: committedFiles });
      return completed;
    });
    return transaction.immediate();
  }

  migrateLegacyWorkspace(workspaceId: string, workspaceRoot: string): ProductLine | undefined {
    const key = workspaceStateKey(workspaceRoot);
    const rows = this.database.sqlite.prepare("select kind, payload_json from workflow_states where workspace_key = ?").all(key) as Array<{ kind: string; payload_json: string }>;
    if (rows.length === 0) return undefined;
    const slug = `legacy-${key}`;
    const existing = this.database.sqlite.prepare("select * from product_lines where slug = ?").get(slug) as Row | undefined;
    if (existing) return readProductLine(existing);
    const transaction = this.database.sqlite.transaction(() => {
      const productLine = this.createProductLine({ slug, name: `Legacy: ${basename(workspaceRoot)}`, description: "Imported from workspace workflow state." });
      this.bindWorkspace(productLine.id, workspaceId, workspaceRoot, true);
      const rawGoal = rows.find((row) => row.kind === "goal");
      const rawPlan = rows.find((row) => row.kind === "plan");
      const now = isoNow();
      const sourceGoal = rawGoal ? JSON.parse(rawGoal.payload_json) as WorkflowGoal : undefined;
      const goal: WorkflowGoalRecord = sourceGoal
        ? { id: `goal_${randomUUID()}`, productLineId: productLine.id, ...sourceGoal }
        : { id: `goal_${randomUUID()}`, productLineId: productLine.id, objective: `Continue ${basename(workspaceRoot)} legacy workflow`, scopeIn: [], scopeOut: [], successCriteria: [], verification: [], stopConditions: [], status: "active", revision: 1, createdAt: now, updatedAt: now };
      this.insertGoal(goal);
      if (rawPlan) {
        const sourcePlan = JSON.parse(rawPlan.payload_json) as WorkflowPlan;
        const milestone = this.createMilestone({ productLineId: productLine.id, goalId: goal.id, title: sourcePlan.title, outcome: sourcePlan.summary ?? sourcePlan.title, status: "active", acceptanceCriteria: sourcePlan.validation });
        const plan: WorkflowPlanRecord = { id: `plan_${randomUUID()}`, milestoneId: milestone.id, ...sourcePlan,
          steps: sourcePlan.steps.map((step) => ({ ...step, stepId: step.stepId ?? `step_${randomUUID()}` })) };
        this.database.sqlite.prepare("insert into workflow_plans (id, milestone_id, payload_json, revision, created_at, updated_at) values (?, ?, ?, ?, ?, ?)")
          .run(plan.id, milestone.id, JSON.stringify(planPayload(plan)), plan.revision, plan.updatedAt, plan.updatedAt);
      }
      this.event(productLine.id, "product_line", productLine.id, "legacy_imported", { workspaceKey: key });
      return productLine;
    });
    return transaction.immediate();
  }

  private createCheckpoint(session: WorkSession, reason: string, summary: CheckpointSummary): WorkflowCheckpoint {
    const checkpoint: WorkflowCheckpoint = { id: `cp_${randomUUID()}`, taskId: session.taskId, workSessionId: session.id, reason,
      deterministic: gitSnapshot(session.workspaceRoot), summary, createdAt: isoNow() };
    this.database.sqlite.prepare(`insert into workflow_checkpoints
      (id, task_id, work_session_id, reason, deterministic_json, summary_json, created_at) values (?, ?, ?, ?, ?, ?, ?)`)
      .run(checkpoint.id, checkpoint.taskId, checkpoint.workSessionId, reason, JSON.stringify(checkpoint.deterministic), JSON.stringify(summary), checkpoint.createdAt);
    return checkpoint;
  }
  private expireLeases(taskId: string): void {
    const expired = this.database.sqlite.prepare(`select * from workflow_work_sessions
      where task_id = ? and mode = 'writer' and status = 'active' and lease_expires_at <= ?`).all(taskId, isoNow()) as Row[];
    for (const row of expired) {
      const session = readSession(row);
      this.createCheckpoint(session, "lease_expired", {});
      this.database.sqlite.prepare("update workflow_work_sessions set status = 'expired', lease_expires_at = null, revision = revision + 1, updated_at = ? where id = ?")
        .run(isoNow(), session.id);
    }
  }
  private activeWriter(taskId: string): Row | undefined { return this.database.sqlite.prepare("select * from workflow_work_sessions where task_id = ? and mode = 'writer' and status = 'active'").get(taskId) as Row | undefined; }
  private activeGoalRow(productLineId: string): Row | undefined { return this.database.sqlite.prepare("select * from workflow_goals where product_line_id = ? and status = 'active'").get(productLineId) as Row | undefined; }
  private activeMilestoneRow(productLineId: string): Row | undefined { return this.database.sqlite.prepare("select * from workflow_milestones where product_line_id = ? and status = 'active'").get(productLineId) as Row | undefined; }
  private productLineUsesWorkspace(productLineId: string, workspaceId: string, workspaceRoot: string): boolean {
    return Boolean(this.database.sqlite.prepare(
      "select 1 from product_line_workspaces where product_line_id = ? and (workspace_id = ? or workspace_root = ?)",
    ).get(productLineId, workspaceId, workspaceRoot));
  }
  private workflowTaskCandidates(workspaceId: string, workspaceRoot: string, request: string): TaskCandidate[] {
    const rows = this.database.sqlite.prepare(`select t.*, p.payload_json as plan_payload, g.payload_json as goal_payload, m.title as milestone_title,
      m.outcome as milestone_outcome, pl.id as product_line_id, pl.name as product_line_name,
      exists(select 1 from product_line_workspaces b
        where b.product_line_id = pl.id and (b.workspace_id = ? or b.workspace_root = ?)) as workspace_match
      from workflow_tasks t
      join workflow_plans p on p.id = t.plan_id
      join workflow_milestones m on m.id = p.milestone_id
      join workflow_goals g on g.id = m.goal_id
      join product_lines pl on pl.id = m.product_line_id
      where t.status in ('queued', 'active', 'blocked')
      order by t.updated_at desc`).all(workspaceId, workspaceRoot) as Row[];
    const genericResume = /继续|接着|上次|resume|continue/i.test(request);
    return rows.map((row) => {
      const task = readTask(row);
      const plan = json<WorkflowPlan>(row.plan_payload);
      const lineageText = `${row.product_line_name} ${row.milestone_title} ${row.milestone_outcome} ${plan.title} ${row.goal_payload}`;
      const taskSemantic = matchScore(request, `${task.title} ${task.scope.join(" ")}`);
      const lineageSemantic = matchScore(request, lineageText);
      const workspaceMatch = Number(row.workspace_match) === 1;
      const legacyLineageMismatch = task.lineageStatus === "legacy" && !genericResume && taskSemantic > 0 && lineageSemantic < 0.2;
      const taskSpecificMatch = taskSemantic >= 0.2;
      const genericWorkspaceResume = genericResume && workspaceMatch;
      const score = legacyLineageMismatch || (!taskSpecificMatch && !genericWorkspaceResume)
        ? 0
        : taskSemantic + Math.min(lineageSemantic, 0.25) + (taskSpecificMatch && workspaceMatch ? 0.25 : 0) + (genericWorkspaceResume ? 0.35 : 0);
      return { task, productLineId: String(row.product_line_id), productLineName: String(row.product_line_name), outcome: String(row.milestone_outcome),
        score };
    }).filter((candidate) => candidate.score > 0)
      .sort((left, right) => right.score - left.score || right.task.updatedAt.localeCompare(left.task.updatedAt));
  }
  private bindWorkspace(productLineId: string, workspaceId: string, workspaceRoot: string, isDefault: boolean): void {
    if (isDefault) this.database.sqlite.prepare("update product_line_workspaces set is_default = 0 where product_line_id = ?").run(productLineId);
    this.database.sqlite.prepare("insert or replace into product_line_workspaces (product_line_id, workspace_id, workspace_root, is_default, created_at) values (?, ?, ?, ?, ?)")
      .run(productLineId, workspaceId, workspaceRoot, isDefault ? 1 : 0, isoNow());
  }
  private insertGoal(goal: WorkflowGoalRecord): void {
    this.database.sqlite.prepare(`insert into workflow_goals (id, product_line_id, payload_json, status, revision, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)`)
      .run(goal.id, goal.productLineId, JSON.stringify(goalPayload(goal)), goal.status, goal.revision, goal.createdAt, goal.updatedAt);
  }
  private insertSession(session: WorkSession): void {
    this.database.sqlite.prepare(`insert into workflow_work_sessions
      (id, task_id, workspace_id, workspace_root, mode, status, implementation_route, lease_expires_at, revision, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(session.id, session.taskId, session.workspaceId, session.workspaceRoot, session.mode, session.status, session.implementationRoute, session.leaseExpiresAt ?? null, session.revision, session.createdAt, session.updatedAt);
  }
  private assertWritePurpose(session: WorkSession, purpose: WorkspaceWritePurpose): WorkSession {
    if (session.implementationRoute === "delegated" && purpose === "direct") {
      throw new Error("This Task requires delegated implementation. Direct workspace writes are blocked; retry the Codex Worker or explicitly start a direct implementation session.");
    }
    if (session.implementationRoute === "direct" && purpose === "delegated") {
      throw new Error("This Task requires direct implementation. Start an adaptive or delegated implementation session before calling a coding subagent.");
    }
    return session;
  }
  private requireProductLine(id: string): ProductLine { const row = this.database.sqlite.prepare("select * from product_lines where id = ?").get(id) as Row | undefined; if (!row) throw new Error(`Unknown Product Line: ${id}`); return readProductLine(row); }
  private requireGoal(id: string): WorkflowGoalRecord { const row = this.database.sqlite.prepare("select * from workflow_goals where id = ?").get(id) as Row | undefined; if (!row) throw new Error(`Unknown Goal: ${id}`); return readGoal(row); }
  private requireMilestone(id: string): Milestone { const row = this.database.sqlite.prepare("select * from workflow_milestones where id = ?").get(id) as Row | undefined; if (!row) throw new Error(`Unknown Milestone: ${id}`); return readMilestone(row); }
  private requirePlan(id: string): WorkflowPlanRecord { const row = this.database.sqlite.prepare("select * from workflow_plans where id = ?").get(id) as Row | undefined; if (!row) throw new Error(`Unknown Plan: ${id}`); return readPlan(row); }
  private requireTask(id: string): WorkflowTask { const row = this.database.sqlite.prepare("select * from workflow_tasks where id = ?").get(id) as Row | undefined; if (!row) throw new Error(`Unknown Task: ${id}`); return readTask(row); }
  private requireSession(id: string): WorkSession { const row = this.database.sqlite.prepare("select * from workflow_work_sessions where id = ?").get(id) as Row | undefined; if (!row) throw new Error(`Unknown Work Session: ${id}`); return readSession(row); }
  private event(productLineId: string | undefined, entityType: string, entityId: string, eventType: string, payload: unknown): void {
    this.database.sqlite.prepare("insert into workflow_events (product_line_id, entity_type, entity_id, event_type, payload_json, created_at) values (?, ?, ?, ?, ?, ?)")
      .run(productLineId ?? null, entityType, entityId, eventType, JSON.stringify(payload), isoNow());
  }
}

type Row = Record<string, unknown>;
interface ScoredCandidate { score: number }
interface TaskCandidate extends ScoredCandidate { task: WorkflowTask; productLineId: string; productLineName: string; outcome: string }
const MATCH_STOP_TERMS = new Set([
  "agent", "data", "deliver", "implementation", "implement", "loop", "milestone", "project", "system", "task", "tested", "workflow",
  "开始", "功能", "工作", "继续", "里程", "任务", "实现", "数据", "系统", "项目", "直接",
]);
const isoNow = () => new Date().toISOString();
const leaseExpiry = () => new Date(Date.now() + WRITER_LEASE_MS).toISOString();
function normalizeSlug(value: string): string { const normalized = value.trim().toLowerCase(); const slug = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); if (slug) return slug; if (!normalized) throw new Error("Product Line slug is required."); return `product-${createHash("sha256").update(normalized).digest("hex").slice(0, 10)}`; }
function json<T>(value: unknown): T { return JSON.parse(String(value)) as T; }
function readProductLine(r: Row): ProductLine { return { id: String(r.id), slug: String(r.slug), name: String(r.name), description: String(r.description), status: r.status as ProductLineStatus, revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at) }; }
function readGoal(r: Row): WorkflowGoalRecord { return { id: String(r.id), productLineId: String(r.product_line_id), ...json<WorkflowGoal>(r.payload_json), status: r.status as WorkflowGoal["status"], revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at) }; }
function readMilestone(r: Row): Milestone { return { id: String(r.id), productLineId: String(r.product_line_id), goalId: String(r.goal_id), title: String(r.title), outcome: String(r.outcome), acceptanceCriteria: json<string[]>(r.acceptance_json), status: r.status as MilestoneStatus, revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at) }; }
function readPlan(r: Row): WorkflowPlanRecord { return { id: String(r.id), milestoneId: String(r.milestone_id), ...json<WorkflowPlan>(r.payload_json), revision: Number(r.revision), updatedAt: String(r.updated_at) }; }
function readTask(r: Row): WorkflowTask { return { id: String(r.id), planId: String(r.plan_id), title: String(r.title), scope: json<string[]>(r.scope_json), planStepIds: json<string[]>(r.plan_step_ids_json), lineageStatus: (r.lineage_status as "legacy" | "verified" | undefined) ?? "legacy", status: r.status as TaskStatus, revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at) }; }
function readSession(r: Row): WorkSession { return { id: String(r.id), taskId: String(r.task_id), workspaceId: String(r.workspace_id), workspaceRoot: String(r.workspace_root), mode: r.mode as WorkSessionMode, status: r.status as WorkSessionStatus, implementationRoute: (r.implementation_route as ImplementationRoute | undefined) ?? "direct", leaseExpiresAt: r.lease_expires_at ? String(r.lease_expires_at) : undefined, revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at) }; }
function readCheckpoint(r: Row): WorkflowCheckpoint { return { id: String(r.id), taskId: String(r.task_id), workSessionId: r.work_session_id ? String(r.work_session_id) : undefined, reason: String(r.reason), deterministic: json<Record<string, unknown>>(r.deterministic_json), summary: json<CheckpointSummary>(r.summary_json), createdAt: String(r.created_at) }; }
function goalPayload(goal: WorkflowGoalRecord): WorkflowGoal { const { id: _id, productLineId: _productLineId, ...payload } = goal; return payload; }
function planPayload(plan: WorkflowPlanRecord): WorkflowPlan { const { id: _id, milestoneId: _milestoneId, ...payload } = plan; return payload; }
function defined<T extends object>(value: T): Partial<T> { return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>; }
function gitSnapshot(workspaceRoot: string): Record<string, unknown> {
  const run = (args: string[]) => { try { return execFileSync("git", args, { cwd: workspaceRoot, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return undefined; } };
  const head = run(["rev-parse", "HEAD"]); const status = run(["status", "--short"]);
  return { workspaceRoot, gitHead: head, dirtyFiles: status ? status.split("\n") : [], capturedAt: isoNow() };
}

function selectUniqueCandidate<T extends ScoredCandidate>(candidates: T[]): T | undefined {
  const top = candidates[0];
  if (!top || top.score < 0.2) return undefined;
  const second = candidates[1];
  if (!second || top.score >= second.score + 0.08) return top;
  return undefined;
}

function matchScore(query: string, candidate: string): number {
  const queryTerms = textFeatures(query);
  const candidateTerms = textFeatures(candidate);
  if (queryTerms.size === 0 || candidateTerms.size === 0) return 0;
  const common = Array.from(queryTerms).filter((term) => candidateTerms.has(term));
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedCandidate = candidate.toLowerCase();
  const containment = normalizedQuery.length >= 3 && normalizedCandidate.includes(normalizedQuery) ? 0.5 : 0;
  const strongTerm = common.some((term) =>
    (/^[a-z0-9]/.test(term) && term.length >= 4) ||
    (/^[\p{Script=Han}]+$/u.test(term) && term.length >= 3),
  ) ? 0.25 : 0;
  const hanBigramSupport = common.filter((term) => /^[\p{Script=Han}]{2}$/u.test(term)).length >= 2 ? 0.2 : 0;
  return common.length / Math.max(1, queryTerms.size) + strongTerm + hanBigramSupport + containment;
}

function textFeatures(value: string): Set<string> {
  const normalized = value.toLowerCase();
  const terms = new Set(normalized.match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? []);
  const han = Array.from(normalized.matchAll(/[\p{Script=Han}]+/gu), (match) => match[0]);
  for (const sequence of han) {
    if (sequence.length >= 3) terms.add(sequence);
    for (let index = 0; index < sequence.length - 1; index += 1) terms.add(sequence.slice(index, index + 2));
  }
  for (const stopTerm of MATCH_STOP_TERMS) terms.delete(stopTerm);
  return terms;
}

function visibleCandidate(candidate: TaskCandidate) {
  return { productLineId: candidate.productLineId, productLine: candidate.productLineName, taskId: candidate.task.id, task: candidate.task.title, outcome: candidate.outcome };
}

function recoveryCard(context: Omit<WorkSessionContext, "session"> & { session?: WorkSession }): Record<string, unknown> {
  return {
    productLine: context.productLine.name,
    result: context.task.title,
    milestone: context.milestone.outcome,
    lastCompleted: context.checkpoint?.summary.completed ?? [],
    nextStep: context.checkpoint?.summary.nextStep ?? context.plan.steps.find((step) => step.status !== "completed" && step.status !== "skipped")?.step,
    boundaries: context.goal.stopConditions.slice(0, 3),
    git: context.checkpoint?.deterministic,
  };
}

function productRecoveryCard(context: ReturnType<WorkflowControlPlane["openProductLine"]>): Record<string, unknown> {
  return { productLine: context.productLine.name, goal: context.goal?.objective, milestone: context.milestone?.outcome, nextStep: context.plan?.steps.find((step) => step.status !== "completed" && step.status !== "skipped")?.step };
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
