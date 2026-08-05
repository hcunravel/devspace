import { randomUUID } from "node:crypto";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { WorkspaceChangeSnapshot } from "./delegated-acceptance.js";
import type { ImplementationRoute } from "./workflow-control-plane.js";
import {
  WorkflowError,
  type WorkflowErrorCode,
} from "./workflow-errors.js";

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

export type WorkflowAgentCallStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type WorkflowAgentCallPurpose =
  | "implementation"
  | "acceptance"
  | "repair"
  | "exploration";

export interface WorkflowAgentCall {
  id: string;
  workflowRunId: string;
  callIndex: number;
  localAgentId?: string;
  localRunId: string;
  purpose: WorkflowAgentCallPurpose;
  provider: string;
  profileName: string;
  model?: string;
  thinking?: string;
  status: WorkflowAgentCallStatus;
  errorCode?: WorkflowErrorCode;
  errorMessage?: string;
  resultBytes?: number;
  createdAt: string;
  updatedAt: string;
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
    const transaction = this.database.sqlite.transaction(() => {
      const result = this.database.sqlite.prepare(
        "update workflow_runs set actual_route = ?, updated_at = ? where id = ?",
      ).run(actualRoute, now, runId);
      if (result.changes !== 1) throw new Error(`Unknown Workflow Run: ${runId}`);
      this.appendEventInTransaction(runId, "route_selected", { actualRoute }, now);
    });
    transaction.immediate();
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

  startAgentCall(input: {
    workflowRunId: string;
    localRunId: string;
    localAgentId?: string;
    purpose: WorkflowAgentCallPurpose;
    provider: string;
    profileName: string;
    model?: string;
    thinking?: string;
    maxCalls: number;
  }): WorkflowAgentCall {
    const now = new Date().toISOString();
    const transaction = this.database.sqlite.transaction(() => {
      const run = this.requireRun(input.workflowRunId);
      if (
        run.status === "accepted"
        || run.status === "committed"
        || run.status === "cancelled"
      ) {
        throw new WorkflowError({
          code: "SCOPE_CONFLICT",
          message: `Workflow Run ${run.id} is ${run.status}; no new agent calls may start.`,
          retryable: false,
          recoveryAction: "RESUME_TASK",
          details: { workflowRunId: run.id, status: run.status },
        });
      }

      const callStats = this.database.sqlite.prepare(`
        select count(*) as count, coalesce(max(call_index), -1) + 1 as next_index
        from workflow_agent_calls
        where workflow_run_id = ?
      `).get(input.workflowRunId) as { count: number; next_index: number };
      const count = Number(callStats.count);
      if (count >= input.maxCalls) {
        throw new WorkflowError({
          code: "AGENT_CALL_LIMIT",
          message: `Workflow Run ${input.workflowRunId} reached its limit of ${input.maxCalls} agent calls.`,
          retryable: false,
          recoveryAction: "SPLIT_TASK",
          details: {
            workflowRunId: input.workflowRunId,
            callsUsed: count,
            maximum: input.maxCalls,
          },
        });
      }

      const call: WorkflowAgentCall = {
        id: `wcall_${randomUUID()}`,
        workflowRunId: input.workflowRunId,
        callIndex: Number(callStats.next_index),
        localAgentId: input.localAgentId,
        localRunId: input.localRunId,
        purpose: input.purpose,
        provider: input.provider,
        profileName: input.profileName,
        model: input.model,
        thinking: input.thinking,
        status: "starting",
        createdAt: now,
        updatedAt: now,
      };
      this.database.sqlite.prepare(`
        insert into workflow_agent_calls (
          id, workflow_run_id, call_index, local_agent_id, local_run_id,
          purpose, provider, profile_name, model, thinking, status,
          error_code, error_message, result_bytes, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, null, ?, ?)
      `).run(
        call.id,
        call.workflowRunId,
        call.callIndex,
        call.localAgentId ?? null,
        call.localRunId,
        call.purpose,
        call.provider,
        call.profileName,
        call.model ?? null,
        call.thinking ?? null,
        call.status,
        now,
        now,
      );
      this.appendEventInTransaction(call.workflowRunId, "agent_call_started", {
        callId: call.id,
        callIndex: call.callIndex,
        purpose: call.purpose,
        provider: call.provider,
        profileName: call.profileName,
        model: call.model,
        thinking: call.thinking,
      }, now);
      return call;
    });
    return transaction.immediate();
  }

  bindAgentCall(localRunId: string, localAgentId: string): WorkflowAgentCall {
    const now = new Date().toISOString();
    const result = this.database.sqlite.prepare(`
      update workflow_agent_calls
      set local_agent_id = ?, updated_at = ?
      where local_run_id = ? and status = 'starting'
    `).run(localAgentId, now, localRunId);
    if (result.changes !== 1) {
      throw new Error(`Unknown or non-starting Workflow agent call: ${localRunId}`);
    }
    return this.requireAgentCall(localRunId);
  }

  markAgentCallRunning(localRunId: string, localAgentId: string): WorkflowAgentCall {
    return this.transitionAgentCall({
      localRunId,
      expectedStatuses: ["starting"],
      status: "running",
      kind: "agent_call_running",
      fields: { localAgentId },
    });
  }

  completeAgentCall(
    localRunId: string,
    input: { resultBytes: number; maxResultBytes: number },
  ): WorkflowAgentCall {
    if (input.resultBytes > input.maxResultBytes) {
      throw new WorkflowError({
        code: "RESULT_TOO_LARGE",
        message: `Agent result is ${input.resultBytes} bytes, exceeding the ${input.maxResultBytes}-byte limit.`,
        retryable: false,
        recoveryAction: "SPLIT_TASK",
        details: {
          localRunId,
          resultBytes: input.resultBytes,
          maximum: input.maxResultBytes,
        },
      });
    }
    return this.transitionAgentCall({
      localRunId,
      expectedStatuses: ["running"],
      status: "completed",
      kind: "agent_call_completed",
      fields: { resultBytes: input.resultBytes },
    });
  }

  failAgentCall(
    localRunId: string,
    error: {
      code: WorkflowErrorCode;
      message: string;
      retryable: boolean;
      recoveryAction: string;
    },
  ): WorkflowAgentCall | undefined {
    const current = this.getAgentCallByLocalRunId(localRunId);
    if (!current) return undefined;
    if (current.status === "failed" || current.status === "cancelled") return current;
    if (current.status === "completed") return current;
    return this.transitionAgentCall({
      localRunId,
      expectedStatuses: ["starting", "running"],
      status: "failed",
      kind: "agent_call_failed",
      fields: {
        errorCode: error.code,
        errorMessage: error.message,
        payload: {
          code: error.code,
          retryable: error.retryable,
          recoveryAction: error.recoveryAction,
        },
      },
    });
  }

  cancelAgentCall(localRunId: string, message: string): WorkflowAgentCall | undefined {
    const current = this.getAgentCallByLocalRunId(localRunId);
    if (!current) return undefined;
    if (current.status === "completed" || current.status === "failed" || current.status === "cancelled") {
      return current;
    }
    return this.transitionAgentCall({
      localRunId,
      expectedStatuses: ["starting", "running"],
      status: "cancelled",
      kind: "agent_call_cancelled",
      fields: { errorMessage: message },
    });
  }

  getAgentCallByLocalRunId(localRunId: string): WorkflowAgentCall | undefined {
    const row = this.database.sqlite.prepare(
      "select * from workflow_agent_calls where local_run_id = ?",
    ).get(localRunId) as Row | undefined;
    return row ? readAgentCall(row) : undefined;
  }

  listAgentCalls(workflowRunId: string): WorkflowAgentCall[] {
    return (this.database.sqlite.prepare(`
      select * from workflow_agent_calls
      where workflow_run_id = ?
      order by call_index
    `).all(workflowRunId) as Row[]).map(readAgentCall);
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

  private requireAgentCall(localRunId: string): WorkflowAgentCall {
    const call = this.getAgentCallByLocalRunId(localRunId);
    if (!call) throw new Error(`Unknown Workflow agent call: ${localRunId}`);
    return call;
  }

  private transitionAgentCall(input: {
    localRunId: string;
    expectedStatuses: WorkflowAgentCallStatus[];
    status: WorkflowAgentCallStatus;
    kind: string;
    fields?: {
      localAgentId?: string;
      resultBytes?: number;
      errorCode?: WorkflowErrorCode;
      errorMessage?: string;
      payload?: Record<string, unknown>;
    };
  }): WorkflowAgentCall {
    const now = new Date().toISOString();
    const transaction = this.database.sqlite.transaction(() => {
      const current = this.requireAgentCall(input.localRunId);
      if (!input.expectedStatuses.includes(current.status)) {
        throw new Error(
          `Invalid Workflow agent call transition: ${current.status} -> ${input.status}`,
        );
      }
      const result = this.database.sqlite.prepare(`
        update workflow_agent_calls
        set status = ?,
            local_agent_id = coalesce(?, local_agent_id),
            result_bytes = coalesce(?, result_bytes),
            error_code = ?,
            error_message = ?,
            updated_at = ?
        where local_run_id = ? and status = ?
      `).run(
        input.status,
        input.fields?.localAgentId ?? null,
        input.fields?.resultBytes ?? null,
        input.fields?.errorCode ?? null,
        input.fields?.errorMessage ?? null,
        now,
        input.localRunId,
        current.status,
      );
      if (result.changes !== 1) {
        throw new Error(`Workflow agent call transition conflict: ${input.localRunId}`);
      }
      this.appendEventInTransaction(current.workflowRunId, input.kind, {
        callId: current.id,
        callIndex: current.callIndex,
        localAgentId: input.fields?.localAgentId ?? current.localAgentId,
        purpose: current.purpose,
        status: input.status,
        resultBytes: input.fields?.resultBytes,
        ...input.fields?.payload,
      }, now);
      return this.requireAgentCall(input.localRunId);
    });
    return transaction.immediate();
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

function readAgentCall(row: Row): WorkflowAgentCall {
  return {
    id: String(row.id),
    workflowRunId: String(row.workflow_run_id),
    callIndex: Number(row.call_index),
    localAgentId: row.local_agent_id ? String(row.local_agent_id) : undefined,
    localRunId: String(row.local_run_id),
    purpose: row.purpose as WorkflowAgentCallPurpose,
    provider: String(row.provider),
    profileName: String(row.profile_name),
    model: row.model ? String(row.model) : undefined,
    thinking: row.thinking ? String(row.thinking) : undefined,
    status: row.status as WorkflowAgentCallStatus,
    errorCode: row.error_code ? row.error_code as WorkflowErrorCode : undefined,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    resultBytes: row.result_bytes === null || row.result_bytes === undefined
      ? undefined
      : Number(row.result_bytes),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}
