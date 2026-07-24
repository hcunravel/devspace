import { randomUUID } from "node:crypto";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { WorkspaceChangeSnapshot } from "./delegated-acceptance.js";
import type { ImplementationRoute } from "./workflow-control-plane.js";

export type WorkflowRunStatus =
  | "active"
  | "accepting"
  | "accepted"
  | "failed"
  | "committed"
  | "cancelled";

export interface WorkflowRun {
  id: string;
  taskId: string;
  workSessionId: string;
  workspaceId: string;
  workspaceRoot: string;
  requestedRoute: ImplementationRoute;
  actualRoute?: "direct" | "delegated";
  status: WorkflowRunStatus;
  baseline: WorkspaceChangeSnapshot;
  acceptancePath?: string;
  commitSha?: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowRunEvent {
  id: number;
  runId: string;
  sequence: number;
  kind: string;
  payload: unknown;
  createdAt: string;
}

export class WorkflowRunStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
  }

  close(): void {
    this.database.close();
  }

  createOrResume(input: {
    taskId: string;
    workSessionId: string;
    workspaceId: string;
    workspaceRoot: string;
    requestedRoute: ImplementationRoute;
    actualRoute?: "direct" | "delegated";
    baseline: WorkspaceChangeSnapshot;
  }): WorkflowRun {
    const existing = this.getByWorkSession(input.workSessionId);
    if (existing) return existing;

    const now = new Date().toISOString();
    const run: WorkflowRun = {
      id: `wrun_${randomUUID()}`,
      taskId: input.taskId,
      workSessionId: input.workSessionId,
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      requestedRoute: input.requestedRoute,
      actualRoute: input.actualRoute,
      status: "active",
      baseline: new Map(input.baseline),
      createdAt: now,
      updatedAt: now,
    };
    const transaction = this.database.sqlite.transaction(() => {
      this.database.sqlite.prepare(`
        insert into workflow_runs (
          id, task_id, work_session_id, workspace_id, workspace_root,
          requested_route, actual_route, status, baseline_json,
          acceptance_path, commit_sha, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, ?, ?)
      `).run(
        run.id,
        run.taskId,
        run.workSessionId,
        run.workspaceId,
        run.workspaceRoot,
        run.requestedRoute,
        run.actualRoute ?? null,
        run.status,
        serializeSnapshot(run.baseline),
        now,
        now,
      );
      this.appendEventInTransaction(run.id, "run_started", {
        taskId: run.taskId,
        workSessionId: run.workSessionId,
        requestedRoute: run.requestedRoute,
        actualRoute: run.actualRoute,
      }, now);
    });
    transaction.immediate();
    return run;
  }

  get(id: string): WorkflowRun | undefined {
    const row = this.database.sqlite.prepare("select * from workflow_runs where id = ?").get(id) as Row | undefined;
    return row ? readRun(row) : undefined;
  }

  getByWorkSession(workSessionId: string): WorkflowRun | undefined {
    const row = this.database.sqlite.prepare(
      "select * from workflow_runs where work_session_id = ?",
    ).get(workSessionId) as Row | undefined;
    return row ? readRun(row) : undefined;
  }

  setActualRoute(runId: string, actualRoute: "direct" | "delegated"): WorkflowRun {
    const now = new Date().toISOString();
    const result = this.database.sqlite.prepare(
      "update workflow_runs set actual_route = ?, updated_at = ? where id = ?",
    ).run(actualRoute, now, runId);
    if (result.changes !== 1) throw new Error(`Unknown Workflow Run: ${runId}`);
    this.appendEvent(runId, "route_selected", { actualRoute });
    return this.requireRun(runId);
  }

  transition(
    runId: string,
    status: WorkflowRunStatus,
    fields: { acceptancePath?: string; commitSha?: string; payload?: unknown } = {},
  ): WorkflowRun {
    const current = this.requireRun(runId);
    assertTransition(current.status, status);
    const now = new Date().toISOString();
    const transaction = this.database.sqlite.transaction(() => {
      this.database.sqlite.prepare(`
        update workflow_runs
        set status = ?, acceptance_path = coalesce(?, acceptance_path),
            commit_sha = coalesce(?, commit_sha), updated_at = ?
        where id = ?
      `).run(status, fields.acceptancePath ?? null, fields.commitSha ?? null, now, runId);
      this.appendEventInTransaction(runId, `status_${status}`, fields.payload ?? {}, now);
    });
    transaction.immediate();
    return this.requireRun(runId);
  }

  appendEvent(runId: string, kind: string, payload: unknown = {}): WorkflowRunEvent {
    this.requireRun(runId);
    const now = new Date().toISOString();
    return this.appendEventInTransaction(runId, kind, payload, now);
  }

  listEvents(runId: string): WorkflowRunEvent[] {
    return (this.database.sqlite.prepare(
      "select * from workflow_run_events where run_id = ? order by sequence",
    ).all(runId) as Row[]).map(readEvent);
  }

  private requireRun(id: string): WorkflowRun {
    const run = this.get(id);
    if (!run) throw new Error(`Unknown Workflow Run: ${id}`);
    return run;
  }

  private appendEventInTransaction(
    runId: string,
    kind: string,
    payload: unknown,
    createdAt: string,
  ): WorkflowRunEvent {
    const sequence = Number(
      this.database.sqlite.prepare(
        "select coalesce(max(sequence), 0) + 1 from workflow_run_events where run_id = ?",
      ).pluck().get(runId),
    );
    const result = this.database.sqlite.prepare(`
      insert into workflow_run_events (run_id, sequence, kind, payload_json, created_at)
      values (?, ?, ?, ?, ?)
    `).run(runId, sequence, kind, JSON.stringify(payload), createdAt);
    return {
      id: Number(result.lastInsertRowid),
      runId,
      sequence,
      kind,
      payload,
      createdAt,
    };
  }
}

function serializeSnapshot(snapshot: WorkspaceChangeSnapshot): string {
  return JSON.stringify(Array.from(snapshot.entries()));
}

function deserializeSnapshot(value: unknown): WorkspaceChangeSnapshot {
  const parsed = JSON.parse(String(value)) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Invalid Workflow Run baseline.");
  return new Map(parsed.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error("Invalid Workflow Run baseline entry.");
    return [String(entry[0]), String(entry[1])] as const;
  }));
}

function assertTransition(from: WorkflowRunStatus, to: WorkflowRunStatus): void {
  if (from === to) return;
  const allowed: Record<WorkflowRunStatus, WorkflowRunStatus[]> = {
    active: ["accepting", "failed", "cancelled"],
    accepting: ["accepted", "failed"],
    accepted: ["committed", "failed"],
    failed: ["accepting", "cancelled"],
    committed: [],
    cancelled: [],
  };
  if (!allowed[from].includes(to)) {
    throw new Error(`Invalid Workflow Run transition: ${from} -> ${to}`);
  }
}

type Row = Record<string, unknown>;

function readRun(row: Row): WorkflowRun {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    workSessionId: String(row.work_session_id),
    workspaceId: String(row.workspace_id),
    workspaceRoot: String(row.workspace_root),
    requestedRoute: row.requested_route as ImplementationRoute,
    actualRoute: row.actual_route ? row.actual_route as "direct" | "delegated" : undefined,
    status: row.status as WorkflowRunStatus,
    baseline: deserializeSnapshot(row.baseline_json),
    acceptancePath: row.acceptance_path ? String(row.acceptance_path) : undefined,
    commitSha: row.commit_sha ? String(row.commit_sha) : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function readEvent(row: Row): WorkflowRunEvent {
  return {
    id: Number(row.id),
    runId: String(row.run_id),
    sequence: Number(row.sequence),
    kind: String(row.kind),
    payload: JSON.parse(String(row.payload_json)) as unknown,
    createdAt: String(row.created_at),
  };
}
