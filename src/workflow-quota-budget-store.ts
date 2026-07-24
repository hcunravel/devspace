import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { CodexWorkflowBudgetAssessment } from "./codex-quota.js";

export type WorkflowQuotaBudgetStatus =
  | "ready"
  | "caution"
  | "blocked"
  | "unavailable"
  | "completed"
  | "failed";

export interface WorkflowQuotaBudgetRecord {
  taskId: string;
  workSessionId?: string;
  status: WorkflowQuotaBudgetStatus;
  assessment: CodexWorkflowBudgetAssessment;
  createdAt: string;
  updatedAt: string;
}

export class WorkflowQuotaBudgetStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
  }

  close(): void {
    this.database.close();
  }

  put(input: {
    taskId: string;
    workSessionId?: string;
    assessment: CodexWorkflowBudgetAssessment;
  }): WorkflowQuotaBudgetRecord {
    const now = new Date().toISOString();
    const status = statusFromVerdict(input.assessment.verdict);
    this.database.sqlite.prepare(`
      insert into workflow_task_quota_budgets (
        task_id, work_session_id, status, assessment_json, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?)
      on conflict(task_id) do update set
        work_session_id = excluded.work_session_id,
        status = excluded.status,
        assessment_json = excluded.assessment_json,
        updated_at = excluded.updated_at
    `).run(
      input.taskId,
      input.workSessionId ?? null,
      status,
      JSON.stringify(input.assessment),
      now,
      now,
    );
    return this.require(input.taskId);
  }

  get(taskId: string): WorkflowQuotaBudgetRecord | undefined {
    const row = this.database.sqlite.prepare(
      "select * from workflow_task_quota_budgets where task_id = ?",
    ).get(taskId) as Row | undefined;
    return row ? readRecord(row) : undefined;
  }

  setStatus(taskId: string, status: "completed" | "failed"): WorkflowQuotaBudgetRecord {
    const result = this.database.sqlite.prepare(
      "update workflow_task_quota_budgets set status = ?, updated_at = ? where task_id = ?",
    ).run(status, new Date().toISOString(), taskId);
    if (result.changes !== 1) throw new Error(`No quota budget exists for Task: ${taskId}`);
    return this.require(taskId);
  }

  private require(taskId: string): WorkflowQuotaBudgetRecord {
    const record = this.get(taskId);
    if (!record) throw new Error(`No quota budget exists for Task: ${taskId}`);
    return record;
  }
}

function statusFromVerdict(
  verdict: CodexWorkflowBudgetAssessment["verdict"],
): WorkflowQuotaBudgetStatus {
  return verdict.toLowerCase() as WorkflowQuotaBudgetStatus;
}

type Row = Record<string, unknown>;

function readRecord(row: Row): WorkflowQuotaBudgetRecord {
  return {
    taskId: String(row.task_id),
    workSessionId: row.work_session_id ? String(row.work_session_id) : undefined,
    status: row.status as WorkflowQuotaBudgetStatus,
    assessment: JSON.parse(String(row.assessment_json)) as CodexWorkflowBudgetAssessment,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
