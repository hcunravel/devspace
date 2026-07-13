import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as z from "zod/v4";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { WorkflowGoal, WorkflowPlan } from "./workflow-core.js";

const planStepSchema = z.object({
  stepId: z.string().optional(),
  step: z.string(),
  status: z.enum(["pending", "in_progress", "blocked", "completed", "skipped"]),
  note: z.string().optional(),
});

const workflowPlanSchema = z.object({
  title: z.string(),
  summary: z.string().optional(),
  scopeIn: z.array(z.string()),
  scopeOut: z.array(z.string()),
  validation: z.array(z.string()),
  risks: z.array(z.string()),
  status: z.enum(["draft", "active", "completed", "archived"]),
  revision: z.number().int().positive(),
  steps: z.array(planStepSchema),
  updatedAt: z.string(),
});

const workflowGoalSchema = z.object({
  objective: z.string(),
  scopeIn: z.array(z.string()),
  scopeOut: z.array(z.string()),
  successCriteria: z.array(z.string()),
  verification: z.array(z.string()),
  stopConditions: z.array(z.string()),
  currentSummary: z.string().optional(),
  status: z.enum(["active", "blocked", "completed", "archived"]),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

type WorkflowKind = "plan" | "goal";

interface WorkflowStateRow {
  revision: number;
  payload_json: string;
}

export class WorkflowStateStore {
  private readonly database: DatabaseHandle;
  private readonly workspaceKey: string;
  private readonly legacyPath: string;

  constructor(stateDir: string, workspaceRoot: string) {
    this.database = openDatabase(stateDir);
    this.workspaceKey = workspaceStateKey(workspaceRoot);
    this.legacyPath = resolve(stateDir, "workflow-core", `${this.workspaceKey}.json`);
    this.importLegacyState();
  }

  getPlan(): WorkflowPlan | undefined {
    return this.read("plan", workflowPlanSchema);
  }

  getGoal(): WorkflowGoal | undefined {
    return this.read("goal", workflowGoalSchema);
  }

  updatePlan(
    expectedRevision: number,
    build: (currentRevision: number) => WorkflowPlan,
  ): WorkflowPlan {
    return this.compareAndSwap("plan", expectedRevision, workflowPlanSchema, build, "Plan");
  }

  createGoal(build: () => WorkflowGoal): WorkflowGoal {
    const transaction = this.database.sqlite.transaction(() => {
      const current = this.readRow("goal");
      if (current) {
        const goal = parsePayload("goal", current.payload_json, workflowGoalSchema);
        if (goal.status === "active") {
          throw new Error("An active Goal already exists. Call get_goal and update or archive it before creating a new one.");
        }
      }
      const goal = build();
      this.database.sqlite.prepare(
        `insert into workflow_states (workspace_key, kind, revision, payload_json, updated_at)
         values (?, 'goal', ?, ?, ?)
         on conflict(workspace_key, kind) do update set
           revision = excluded.revision,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(this.workspaceKey, goal.revision, JSON.stringify(goal), goal.updatedAt);
      return goal;
    });
    return transaction.immediate();
  }

  updateGoal(
    expectedRevision: number,
    build: (current: WorkflowGoal) => WorkflowGoal,
  ): WorkflowGoal {
    const transaction = this.database.sqlite.transaction(() => {
      const row = this.readRow("goal");
      if (!row) throw new Error("No current Goal. Call create_goal first.");
      const current = parsePayload("goal", row.payload_json, workflowGoalSchema);
      if (row.revision !== expectedRevision) {
        throw new Error(`Goal revision conflict: current revision is ${row.revision}. Reload get_goal before updating.`);
      }
      const goal = build(current);
      const result = this.database.sqlite.prepare(
        `update workflow_states set revision = ?, payload_json = ?, updated_at = ?
         where workspace_key = ? and kind = 'goal' and revision = ?`,
      ).run(goal.revision, JSON.stringify(goal), goal.updatedAt, this.workspaceKey, expectedRevision);
      if (result.changes !== 1) throw new Error("Goal revision conflict. Reload get_goal before updating.");
      return goal;
    });
    return transaction.immediate();
  }

  close(): void {
    this.database.close();
  }

  private compareAndSwap<T extends WorkflowPlan>(
    kind: "plan",
    expectedRevision: number,
    schema: typeof workflowPlanSchema,
    build: (currentRevision: number) => T,
    label: string,
  ): T {
    const transaction = this.database.sqlite.transaction(() => {
      const row = this.readRow(kind);
      if (row) parsePayload(kind, row.payload_json, schema);
      const currentRevision = row?.revision ?? 0;
      if (currentRevision !== expectedRevision) {
        throw new Error(`${label} revision conflict: current revision is ${currentRevision}. Reload get_${kind} before updating.`);
      }
      const value = build(currentRevision);
      if (!row) {
        this.database.sqlite.prepare(
          `insert into workflow_states (workspace_key, kind, revision, payload_json, updated_at)
           values (?, ?, ?, ?, ?)`,
        ).run(this.workspaceKey, kind, value.revision, JSON.stringify(value), value.updatedAt);
      } else {
        const result = this.database.sqlite.prepare(
          `update workflow_states set revision = ?, payload_json = ?, updated_at = ?
           where workspace_key = ? and kind = ? and revision = ?`,
        ).run(value.revision, JSON.stringify(value), value.updatedAt, this.workspaceKey, kind, expectedRevision);
        if (result.changes !== 1) throw new Error(`${label} revision conflict. Reload get_${kind} before updating.`);
      }
      return value;
    });
    return transaction.immediate();
  }

  private read<T>(kind: WorkflowKind, schema: z.ZodType<T>): T | undefined {
    const row = this.readRow(kind);
    return row ? parsePayload(kind, row.payload_json, schema) : undefined;
  }

  private readRow(kind: WorkflowKind): WorkflowStateRow | undefined {
    return this.database.sqlite.prepare(
      "select revision, payload_json from workflow_states where workspace_key = ? and kind = ?",
    ).get(this.workspaceKey, kind) as WorkflowStateRow | undefined;
  }

  private importLegacyState(): void {
    if (!existsSync(this.legacyPath)) return;
    const existing = this.database.sqlite.prepare(
      "select count(*) as count from workflow_states where workspace_key = ?",
    ).get(this.workspaceKey) as { count: number };
    if (existing.count > 0) return;

    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.legacyPath, "utf8"));
    } catch (error) {
      throw new Error(`Invalid legacy workflow state ${this.legacyPath}: ${errorMessage(error)}`);
    }
    const record = z.object({
      plan: workflowPlanSchema.optional(),
      goal: workflowGoalSchema.optional(),
    }).parse(raw);
    const transaction = this.database.sqlite.transaction(() => {
      if (record.plan) this.insertImported("plan", record.plan);
      if (record.goal) this.insertImported("goal", record.goal);
    });
    transaction.immediate();
  }

  private insertImported(kind: WorkflowKind, value: WorkflowPlan | WorkflowGoal): void {
    this.database.sqlite.prepare(
      `insert or ignore into workflow_states (workspace_key, kind, revision, payload_json, updated_at)
       values (?, ?, ?, ?, ?)`,
    ).run(this.workspaceKey, kind, value.revision, JSON.stringify(value), value.updatedAt);
  }
}

export function workspaceStateKey(workspaceRoot: string): string {
  return createHash("sha256").update(resolve(workspaceRoot)).digest("hex").slice(0, 24);
}

function parsePayload<T>(kind: WorkflowKind, payload: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(payload));
  } catch (error) {
    throw new Error(`Invalid durable workflow ${kind} state: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
