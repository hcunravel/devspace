import {
  changedFilesSince,
  snapshotWorkspaceChanges,
} from "./delegated-acceptance.js";
import { DynamicWorkflowStore } from "./dynamic-workflow-store.js";
import { WorkflowControlPlane } from "./workflow-control-plane.js";
import {
  WorkflowQuotaBudgetStore,
  type WorkflowQuotaBudgetRecord,
} from "./workflow-quota-budget-store.js";
import {
  WorkflowRunStore,
  type WorkflowRun,
  type WorkflowRunEvent,
} from "./workflow-run-store.js";

export interface WorkflowTimelineEntry {
  sequence: number;
  at: string;
  kind: string;
  summary: string;
}

export interface WorkflowRecoveryCapsule {
  generatedAt: string;
  productLine: { id: string; name: string };
  goal: { id: string; objective: string };
  milestone: { id: string; title: string; outcome: string };
  task: { id: string; title: string; status: string };
  session: {
    id: string;
    status: string;
    mode: string;
    implementationRoute: string;
    writerLeaseLive: boolean;
  };
  run?: {
    id: string;
    status: string;
    actualRoute?: string;
    acceptancePath?: string;
    commitSha?: string;
  };
  quota?: {
    status: string;
    verdict: string;
    implementation: string;
    acceptance: string;
    fullReserve: string;
  };
  dynamicWorkflow?: {
    status: string;
    revision: number;
    currentStage?: string;
  };
  workspace: {
    root: string;
    changedFiles: string[];
    baselineAvailable: boolean;
  };
  lastEvent?: WorkflowTimelineEntry;
  timeline: WorkflowTimelineEntry[];
  nextAction: {
    action: string;
    reason: string;
  };
}

export async function buildWorkflowRecoveryCapsule(input: {
  stateDir: string;
  workSessionId: string;
}): Promise<WorkflowRecoveryCapsule> {
  const control = new WorkflowControlPlane(input.stateDir);
  const runs = new WorkflowRunStore(input.stateDir);
  const budgets = new WorkflowQuotaBudgetStore(input.stateDir);
  const workflows = new DynamicWorkflowStore(input.stateDir);
  try {
    const context = control.getSessionContext(input.workSessionId);
    const run = runs.getByWorkSession(input.workSessionId);
    const budget = budgets.get(context.task.id);
    const dynamicWorkflow = run ? workflows.get(run.id) : undefined;
    const events = run ? runs.listEvents(run.id) : [];
    const timeline = events.map(timelineEntry);
    const current = await snapshotWorkspaceChanges(
      context.session.workspaceRoot,
    ).catch(() => undefined);
    const changedFiles = run && current
      ? changedFilesSince(run.baseline, current)
      : [];
    const writerLeaseLive = context.session.mode === "writer" &&
      context.session.status === "active" &&
      Boolean(
        context.session.leaseExpiresAt &&
        Date.parse(context.session.leaseExpiresAt) > Date.now(),
      );
    return {
      generatedAt: new Date().toISOString(),
      productLine: {
        id: context.productLine.id,
        name: context.productLine.name,
      },
      goal: {
        id: context.goal.id,
        objective: context.goal.objective,
      },
      milestone: {
        id: context.milestone.id,
        title: context.milestone.title,
        outcome: context.milestone.outcome,
      },
      task: {
        id: context.task.id,
        title: context.task.title,
        status: context.task.status,
      },
      session: {
        id: context.session.id,
        status: context.session.status,
        mode: context.session.mode,
        implementationRoute: context.session.implementationRoute,
        writerLeaseLive,
      },
      run: run ? visibleRun(run) : undefined,
      quota: budget ? visibleBudget(budget) : undefined,
      dynamicWorkflow: dynamicWorkflow
        ? {
            status: dynamicWorkflow.workflow.status,
            revision: dynamicWorkflow.revision,
            currentStage: dynamicWorkflow.workflow.stages.find(
              (stage) => stage.status === "running" ||
                (stage.required && stage.status === "pending"),
            )?.kind,
          }
        : undefined,
      workspace: {
        root: context.session.workspaceRoot,
        changedFiles,
        baselineAvailable: Boolean(run && current),
      },
      lastEvent: timeline.at(-1),
      timeline,
      nextAction: nextRecoveryAction({
        run,
        sessionStatus: context.session.status,
        writerLeaseLive,
        taskStatus: context.task.status,
        budget,
      }),
    };
  } finally {
    workflows.close();
    budgets.close();
    runs.close();
    control.close();
  }
}

export function timelineEntry(event: WorkflowRunEvent): WorkflowTimelineEntry {
  return {
    sequence: event.sequence,
    at: event.createdAt,
    kind: event.kind,
    summary: summarizeEvent(event),
  };
}

function summarizeEvent(event: WorkflowRunEvent): string {
  const payload = record(event.payload);
  switch (event.kind) {
    case "run_started":
      return `Run started with ${string(payload.requestedRoute) ?? "unknown"} routing.`;
    case "route_selected":
      return `Implementation route selected: ${string(payload.actualRoute) ?? "unknown"}.`;
    case "quota_budget_assessed":
      return `Quota budget: ${string(payload.verdict) ?? "unknown"}.`;
    case "agent_scheduled":
      return `Implementation agent scheduled${string(payload.model) ? ` on ${string(payload.model)}` : ""}.`;
    case "agent_call_started":
      return `Agent call ${string(payload.callIndex) ?? "unknown"} started for ${string(payload.purpose) ?? "workflow work"}.`;
    case "agent_call_running":
      return `Agent call ${string(payload.callIndex) ?? "unknown"} is running.`;
    case "agent_call_completed":
      return `Agent call ${string(payload.callIndex) ?? "unknown"} completed${string(payload.resultBytes) ? ` with ${string(payload.resultBytes)} bytes` : ""}.`;
    case "agent_call_failed":
      return `Agent call ${string(payload.callIndex) ?? "unknown"} failed with ${string(payload.code) ?? "an error"}.`;
    case "agent_call_cancelled":
      return `Agent call ${string(payload.callIndex) ?? "unknown"} was cancelled.`;
    case "implementation_finished":
      return `Implementation finished with status ${string(payload.status) ?? "unknown"}.`;
    case "acceptance_started":
      return `Independent acceptance started${string(payload.model) ? ` on ${string(payload.model)}` : ""}.`;
    case "acceptance_finished":
      return `Independent acceptance finished: ${string(payload.verdict) ?? "unknown"}.`;
    case "repair_started":
      return `Bounded repair attempt ${string(payload.attempt) ?? "unknown"} started.`;
    case "repair_finished":
      return `Bounded repair finished with status ${string(payload.status) ?? "unknown"}.`;
    case "auto_recovery":
      return `Automatic recovery retried ${string(payload.stage) ?? "operation"} after ${string(payload.code) ?? "transient error"}.`;
    case "dynamic_workflow_created":
      return `Controlled Dynamic Workflow created with status ${string(payload.status) ?? "unknown"}.`;
    case "dynamic_workflow_replanned":
      return `Controlled Dynamic Workflow replanned with status ${string(payload.status) ?? "unknown"}.`;
    case "dynamic_stage_changed":
      return `Dynamic stage ${string(payload.stage) ?? "unknown"} changed to ${string(payload.status) ?? "unknown"}.`;
    case "status_accepting":
      return `Finalization started with requested verdict ${string(payload.requestedVerdict) ?? "unknown"}.`;
    case "status_accepted":
      return `Acceptance passed for ${arrayLength(payload.changedFiles)} attributed file(s).`;
    case "status_failed":
      return `Run failed at ${string(payload.stage) ?? "acceptance/finalization"}.`;
    case "status_committed":
      return `Accepted files committed${string(payload.commit) ? ` as ${shortSha(string(payload.commit)!)}.` : "."}`;
    default:
      return event.kind.replaceAll("_", " ");
  }
}

function visibleRun(run: WorkflowRun): WorkflowRecoveryCapsule["run"] {
  return {
    id: run.id,
    status: run.status,
    actualRoute: run.actualRoute,
    acceptancePath: run.acceptancePath,
    commitSha: run.commitSha,
  };
}

function visibleBudget(
  budget: WorkflowQuotaBudgetRecord,
): NonNullable<WorkflowRecoveryCapsule["quota"]> {
  const assessment = budget.assessment;
  return {
    status: budget.status,
    verdict: assessment.verdict,
    implementation: `${assessment.budget.implementation.model ?? "default"} thinking=${assessment.budget.implementation.thinking ?? "default"}`,
    acceptance: `${assessment.budget.acceptance.model} thinking=${assessment.budget.acceptance.thinking}`,
    fullReserve: `${assessment.budget.totalRequiredPrimaryRemainingPercent}% five-hour / ${assessment.budget.totalRequiredSecondaryRemainingPercent}% weekly`,
  };
}

function nextRecoveryAction(input: {
  run?: WorkflowRun;
  sessionStatus: string;
  writerLeaseLive: boolean;
  taskStatus: string;
  budget?: WorkflowQuotaBudgetRecord;
}): WorkflowRecoveryCapsule["nextAction"] {
  if (input.taskStatus === "completed" || input.run?.status === "committed") {
    return {
      action: "DONE",
      reason: "The accepted commit exists and the Task is closed.",
    };
  }
  if (!input.writerLeaseLive || input.sessionStatus !== "active") {
    return {
      action: "RESUME_TASK",
      reason: "The Writer Session is not live; resume it before any workspace write.",
    };
  }
  if (
    input.budget?.status === "blocked" ||
    input.budget?.status === "unavailable"
  ) {
    return {
      action: "RECHECK_QUOTA",
      reason: "The persisted full-workflow quota budget is not ready.",
    };
  }
  if (input.run?.status === "failed") {
    return {
      action: "REVIEW_AND_REPAIR",
      reason: "The last Run failed; inspect its final timeline event and acceptance report before retrying.",
    };
  }
  if (input.run?.actualRoute === "delegated") {
    return {
      action: "SHOW_SUBAGENT",
      reason: "A delegated implementation owns the active Run.",
    };
  }
  return {
    action: "CONTINUE_IMPLEMENTATION",
    reason: "The Writer and Workflow Run are active.",
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : undefined;
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function shortSha(value: string): string {
  return value.slice(0, 12);
}
