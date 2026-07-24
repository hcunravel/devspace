import type { CodexWorkflowBudgetAssessment } from "./codex-quota.js";
import type { ImplementationRoute, WorkIntent } from "./workflow-control-plane.js";

export type DynamicWorkflowStageKind =
  | "inspect"
  | "implement"
  | "verify"
  | "accept"
  | "repair"
  | "finalize";

export type DynamicWorkflowStageStatus =
  | "pending"
  | "running"
  | "completed"
  | "skipped"
  | "blocked"
  | "failed";

export interface DynamicWorkflowStage {
  kind: DynamicWorkflowStageKind;
  status: DynamicWorkflowStageStatus;
  required: boolean;
  allowedExecutors: Array<"devspace" | "codex" | "system">;
  preferredExecutor: "devspace" | "codex" | "system";
  maxAttempts: number;
  attempts: number;
  reason: string;
  evidence?: string[];
}

export interface ControlledDynamicWorkflow {
  version: 1;
  intent: WorkIntent;
  requestedRoute: ImplementationRoute;
  status: "active" | "blocked" | "completed" | "failed";
  policy: {
    writerRequired: boolean;
    acceptanceRequired: boolean;
    exactFileCommitRequired: boolean;
    pushAllowed: false;
    externalEffectsAllowed: false;
    maxRepairAttempts: 1;
    mayEscalatePermissions: false;
  };
  stages: DynamicWorkflowStage[];
  createdAt: string;
  updatedAt: string;
}

export function buildControlledDynamicWorkflow(input: {
  intent: WorkIntent;
  requestedRoute: ImplementationRoute;
  taskContent: string;
  quota?: CodexWorkflowBudgetAssessment;
  allowQuotaRisk?: boolean;
}): ControlledDynamicWorkflow {
  const now = new Date().toISOString();
  const writeWorkflow = input.intent === "implement";
  const riskSensitive = /(security|oauth|authorization|database|migration|runtime|cron|commit|trading|risk|account|安全|认证|权限|数据库|迁移|运行时|定时|提交|交易|风控|账户)/i.test(
    input.taskContent,
  );
  const delegatedReady = input.quota
    ? input.quota.verdict === "READY" || input.allowQuotaRisk === true
    : true;
  const executors = implementationExecutors(input.requestedRoute, delegatedReady);
  const blocked = writeWorkflow && executors.length === 0;
  const stages: DynamicWorkflowStage[] = [
    stage("inspect", true, ["devspace"], "devspace", 1, "Read the minimum relevant project evidence and instructions."),
  ];
  if (writeWorkflow) {
    stages.push(
      stage(
        "implement",
        true,
        executors,
        preferredExecutor(input.requestedRoute, executors),
        1,
        implementationReason(input.requestedRoute, delegatedReady),
        blocked ? "blocked" : "pending",
      ),
      stage(
        "verify",
        true,
        ["devspace", "codex"],
        "devspace",
        2,
        riskSensitive
          ? "Focused verification plus broader protected-domain checks are mandatory."
          : "Focused deterministic verification is mandatory.",
      ),
      stage(
        "accept",
        true,
        ["devspace", "codex"],
        input.requestedRoute === "direct" ? "devspace" : "codex",
        2,
        riskSensitive
          ? "Risk-sensitive writes require independent acceptance when Codex quota is ready."
          : "Every write workflow requires an acceptance verdict.",
      ),
      stage("repair", false, executors, preferredExecutor(input.requestedRoute, executors), 1, "At most one bounded repair may follow failed acceptance."),
      stage("finalize", true, ["system"], "system", 2, "Only finish_task may report, commit exact accepted files, and close the Task."),
    );
  }
  return {
    version: 1,
    intent: input.intent,
    requestedRoute: input.requestedRoute,
    status: blocked ? "blocked" : "active",
    policy: {
      writerRequired: writeWorkflow,
      acceptanceRequired: writeWorkflow,
      exactFileCommitRequired: writeWorkflow,
      pushAllowed: false,
      externalEffectsAllowed: false,
      maxRepairAttempts: 1,
      mayEscalatePermissions: false,
    },
    stages,
    createdAt: now,
    updatedAt: now,
  };
}

function implementationExecutors(
  route: ImplementationRoute,
  delegatedReady: boolean,
): Array<"devspace" | "codex"> {
  if (route === "direct") return ["devspace"];
  if (route === "delegated") return delegatedReady ? ["codex"] : [];
  return delegatedReady ? ["devspace", "codex"] : ["devspace"];
}

function preferredExecutor(
  route: ImplementationRoute,
  executors: Array<"devspace" | "codex">,
): "devspace" | "codex" {
  if (route === "adaptive" && executors.includes("devspace")) return "devspace";
  return executors[0] ?? "devspace";
}

function implementationReason(
  route: ImplementationRoute,
  delegatedReady: boolean,
): string {
  if (route === "adaptive" && delegatedReady) {
    return "Use DevSpace first; Codex is a quota-approved fallback.";
  }
  if (route === "adaptive") {
    return "Use DevSpace only because the full Codex workflow budget is not ready.";
  }
  if (route === "delegated" && !delegatedReady) {
    return "Delegated implementation is blocked by the full-workflow quota budget.";
  }
  return route === "direct"
    ? "The Task explicitly requires direct DevSpace implementation."
    : "The Task explicitly requires delegated Codex implementation.";
}

function stage(
  kind: DynamicWorkflowStageKind,
  required: boolean,
  allowedExecutors: DynamicWorkflowStage["allowedExecutors"],
  preferredExecutor: DynamicWorkflowStage["preferredExecutor"],
  maxAttempts: number,
  reason: string,
  status: DynamicWorkflowStageStatus = "pending",
): DynamicWorkflowStage {
  return {
    kind,
    status,
    required,
    allowedExecutors,
    preferredExecutor,
    maxAttempts,
    attempts: 0,
    reason,
  };
}
