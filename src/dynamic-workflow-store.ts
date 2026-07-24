import { openDatabase, type DatabaseHandle } from "./db/client.js";
import {
  type ControlledDynamicWorkflow,
  type DynamicWorkflowStageKind,
  type DynamicWorkflowStageStatus,
} from "./dynamic-workflow.js";

export interface StoredDynamicWorkflow {
  runId: string;
  workflow: ControlledDynamicWorkflow;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export class DynamicWorkflowStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
  }

  close(): void {
    this.database.close();
  }

  createOrGet(runId: string, workflow: ControlledDynamicWorkflow): StoredDynamicWorkflow {
    const existing = this.get(runId);
    if (existing) return existing;
    const now = new Date().toISOString();
    this.database.sqlite.prepare(`
      insert into workflow_run_plans (
        run_id, payload_json, revision, created_at, updated_at
      ) values (?, ?, 1, ?, ?)
    `).run(runId, JSON.stringify(workflow), now, now);
    return this.require(runId);
  }

  get(runId: string): StoredDynamicWorkflow | undefined {
    const row = this.database.sqlite.prepare(
      "select * from workflow_run_plans where run_id = ?",
    ).get(runId) as Row | undefined;
    return row ? readStored(row) : undefined;
  }

  replan(runId: string, workflow: ControlledDynamicWorkflow): StoredDynamicWorkflow {
    const current = this.require(runId);
    if (current.workflow.stages.some((stage) => stage.attempts > 0)) {
      throw new Error("Dynamic Workflow cannot be replanned after stage execution starts.");
    }
    const now = new Date().toISOString();
    const next = {
      ...workflow,
      createdAt: current.workflow.createdAt,
      updatedAt: now,
    };
    const result = this.database.sqlite.prepare(`
      update workflow_run_plans
      set payload_json = ?, revision = revision + 1, updated_at = ?
      where run_id = ? and revision = ?
    `).run(JSON.stringify(next), now, runId, current.revision);
    if (result.changes !== 1) throw new Error("Dynamic Workflow revision conflict.");
    return this.require(runId);
  }

  updateStage(input: {
    runId: string;
    kind: DynamicWorkflowStageKind;
    status: DynamicWorkflowStageStatus;
    executor?: "devspace" | "codex" | "system";
    evidence?: string[];
  }): StoredDynamicWorkflow {
    const current = this.require(input.runId);
    const index = current.workflow.stages.findIndex((stage) => stage.kind === input.kind);
    if (index < 0) throw new Error(`Dynamic Workflow has no ${input.kind} stage.`);
    const stage = current.workflow.stages[index]!;
    if (input.executor && !stage.allowedExecutors.includes(input.executor)) {
      throw new Error(`${input.executor} is not allowed to execute Dynamic Workflow stage ${input.kind}.`);
    }
    const attempts = input.status === "running" ? stage.attempts + 1 : stage.attempts;
    if (attempts > stage.maxAttempts) {
      throw new Error(`Dynamic Workflow stage ${input.kind} exceeded maxAttempts=${stage.maxAttempts}.`);
    }
    const stages = current.workflow.stages.map((candidate, candidateIndex) =>
      candidateIndex === index
        ? {
            ...candidate,
            status: input.status,
            attempts,
            evidence: input.evidence ?? candidate.evidence,
          }
        : candidate,
    );
    const requiredStages = stages.filter((candidate) => candidate.required);
    const status: ControlledDynamicWorkflow["status"] =
      requiredStages.some((candidate) => candidate.status === "blocked")
        ? "blocked"
        : requiredStages.some((candidate) => candidate.status === "failed")
          ? "failed"
          : requiredStages.every((candidate) =>
              candidate.status === "completed" || candidate.status === "skipped"
            )
            ? "completed"
            : "active";
    const now = new Date().toISOString();
    const workflow: ControlledDynamicWorkflow = {
      ...current.workflow,
      status,
      stages,
      updatedAt: now,
    };
    const result = this.database.sqlite.prepare(`
      update workflow_run_plans
      set payload_json = ?, revision = revision + 1, updated_at = ?
      where run_id = ? and revision = ?
    `).run(JSON.stringify(workflow), now, input.runId, current.revision);
    if (result.changes !== 1) throw new Error("Dynamic Workflow revision conflict.");
    return this.require(input.runId);
  }

  private require(runId: string): StoredDynamicWorkflow {
    const workflow = this.get(runId);
    if (!workflow) throw new Error(`No Dynamic Workflow exists for Run: ${runId}`);
    return workflow;
  }
}

type Row = Record<string, unknown>;

function readStored(row: Row): StoredDynamicWorkflow {
  return {
    runId: String(row.run_id),
    workflow: JSON.parse(String(row.payload_json)) as ControlledDynamicWorkflow,
    revision: Number(row.revision),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
