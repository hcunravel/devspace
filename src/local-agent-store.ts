import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { openDatabase, type DatabaseHandle } from "./db/client.js";
import type { ServerConfig } from "./config.js";
import { readExecutionPolicy, type LocalAgentExecutionPolicy } from "./local-agent-execution-policy.js";
import type { LocalAgentUsage } from "./local-agent-runtime.js";

export type LocalAgentStatus = "starting" | "running" | "idle" | "error" | "stopped";
export type LocalAgentSchedulerKind = "in_process" | "detached";

export interface LocalAgentRecord {
  id: string;
  workspaceId?: string;
  workspaceRoot: string;
  profileName: string;
  provider: string;
  model?: string;
  requestedModel?: string;
  acceptedModel?: string;
  observedProvider?: string;
  observedModel?: string;
  usage?: LocalAgentUsage;
  thinking?: string;
  executionPolicy: LocalAgentExecutionPolicy;
  parentAgentId?: string;
  purpose?: "implementation" | "acceptance" | "repair" | "exploration";
  runId?: string;
  schedulerKind?: LocalAgentSchedulerKind;
  schedulerHandle?: string;
  providerSessionId?: string;
  status: LocalAgentStatus;
  latestResponse?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLocalAgentRecordInput {
  workspaceId?: string;
  workspaceRoot: string;
  profileName: string;
  provider: string;
  model?: string;
  requestedModel?: string;
  thinking?: string;
  executionPolicy: LocalAgentExecutionPolicy;
  parentAgentId?: string;
  purpose?: LocalAgentRecord["purpose"];
  runId?: string;
}

export interface LocalAgentListScope {
  workspaceId?: string;
  workspaceRoot?: string;
}

interface LocalAgentRow {
  id: string;
  workspace_id: string | null;
  workspace_root: string;
  profile_name: string;
  provider: string;
  model: string | null;
  requested_model: string | null;
  accepted_model: string | null;
  observed_provider: string | null;
  observed_model: string | null;
  usage_json: string | null;
  thinking: string | null;
  execution_policy: string;
  parent_agent_id: string | null;
  purpose: string | null;
  run_id: string | null;
  scheduler_kind: string | null;
  scheduler_handle: string | null;
  provider_session_id: string | null;
  status: string;
  latest_response: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export class LocalAgentStore {
  private readonly database: DatabaseHandle;

  constructor(stateDir: string) {
    this.database = openDatabase(stateDir);
  }

  list(scope: LocalAgentListScope = {}): LocalAgentRecord[] {
    let rows: LocalAgentRow[];
    if (scope.workspaceId) {
      rows = this.database.sqlite
        .prepare(
          `select * from local_agent_sessions
           where workspace_id = ?
           order by updated_at desc`,
        )
        .all(scope.workspaceId) as LocalAgentRow[];
    } else if (scope.workspaceRoot) {
      rows = this.database.sqlite
        .prepare(
          `select * from local_agent_sessions
           where workspace_root = ?
           order by updated_at desc`,
        )
        .all(resolve(scope.workspaceRoot)) as LocalAgentRow[];
    } else {
      rows = this.database.sqlite
        .prepare("select * from local_agent_sessions order by updated_at desc")
        .all() as LocalAgentRow[];
    }

    return rows.map(rowToLocalAgentRecord);
  }

  create(input: CreateLocalAgentRecordInput): LocalAgentRecord {
    const now = new Date().toISOString();
    const record: LocalAgentRecord = {
      id: `agt_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
      workspaceId: input.workspaceId,
      workspaceRoot: resolve(input.workspaceRoot),
      profileName: input.profileName,
      provider: input.provider,
      model: input.model,
      requestedModel: input.requestedModel,
      acceptedModel: input.model,
      thinking: input.thinking,
      executionPolicy: input.executionPolicy,
      parentAgentId: input.parentAgentId,
      purpose: input.purpose,
      runId: input.runId ?? randomUUID(),
      status: "starting",
      createdAt: now,
      updatedAt: now,
    };

    this.database.sqlite
      .prepare(
        `insert into local_agent_sessions (
          id,
          workspace_id,
          workspace_root,
          profile_name,
          provider,
          model,
          requested_model,
          accepted_model,
          observed_provider,
          observed_model,
          usage_json,
          thinking,
          execution_policy,
          parent_agent_id,
          purpose,
          run_id,
          scheduler_kind,
          scheduler_handle,
          status,
          created_at,
          updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.workspaceId ?? null,
        record.workspaceRoot,
        record.profileName,
        record.provider,
        record.model ?? null,
        record.requestedModel ?? null,
        record.acceptedModel ?? null,
        null,
        null,
        null,
        record.thinking ?? null,
        record.executionPolicy,
        record.parentAgentId ?? null,
        record.purpose ?? null,
        record.runId ?? null,
        null,
        null,
        record.status,
        record.createdAt,
        record.updatedAt,
      );

    return record;
  }

  get(idOrPrefix: string): LocalAgentRecord | undefined {
    const exact = this.database.sqlite
      .prepare(
        `select * from local_agent_sessions
         where id = ? or provider_session_id = ?
         limit 1`,
      )
      .get(idOrPrefix, idOrPrefix) as LocalAgentRow | undefined;
    if (exact) return rowToLocalAgentRecord(exact);

    const matches = this.database.sqlite
      .prepare(
        `select * from local_agent_sessions
         where id like ? escape '\\' or provider_session_id like ? escape '\\'
         order by updated_at desc`,
      )
      .all(`${escapeLike(idOrPrefix)}%`, `${escapeLike(idOrPrefix)}%`) as LocalAgentRow[];

    return matches.length === 1 ? rowToLocalAgentRecord(matches[0]!) : undefined;
  }

  update(id: string, patch: Partial<Omit<LocalAgentRecord, "id" | "createdAt">>): LocalAgentRecord {
    const current = this.getById(id);
    if (!current) throw new Error(`Unknown subagent id: ${id}`);

    const updated: LocalAgentRecord = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };

    this.database.sqlite
      .prepare(
        `update local_agent_sessions set
          workspace_id = ?,
          workspace_root = ?,
          profile_name = ?,
          provider = ?,
          model = ?,
          requested_model = ?,
          accepted_model = ?,
          observed_provider = ?,
          observed_model = ?,
          usage_json = ?,
          thinking = ?,
          execution_policy = ?,
          parent_agent_id = ?,
          purpose = ?,
          run_id = ?,
          scheduler_kind = ?,
          scheduler_handle = ?,
          provider_session_id = ?,
          status = ?,
          latest_response = ?,
          error = ?,
          updated_at = ?
         where id = ?`,
      )
      .run(
        updated.workspaceId ?? null,
        resolve(updated.workspaceRoot),
        updated.profileName,
        updated.provider,
        updated.model ?? null,
        updated.requestedModel ?? null,
        updated.acceptedModel ?? null,
        updated.observedProvider ?? null,
        updated.observedModel ?? null,
        updated.usage ? JSON.stringify(updated.usage) : null,
        updated.thinking ?? null,
        updated.executionPolicy,
        updated.parentAgentId ?? null,
        updated.purpose ?? null,
        updated.runId ?? null,
        updated.schedulerKind ?? null,
        updated.schedulerHandle ?? null,
        updated.providerSessionId ?? null,
        updated.status,
        updated.latestResponse ?? null,
        updated.error ?? null,
        updated.updatedAt,
        updated.id,
      );

    return updated;
  }

  close(): void {
    this.database.close();
  }

  beginRun(
    id: string,
    input: {
      runId: string;
      model?: string;
      requestedModel?: string;
      thinking?: string;
      executionPolicy: LocalAgentExecutionPolicy;
    },
  ): LocalAgentRecord {
    const now = new Date().toISOString();
    const result = this.database.sqlite.prepare(
      `update local_agent_sessions set
        status = 'starting', run_id = ?, scheduler_kind = null, scheduler_handle = null,
        model = ?, requested_model = ?, accepted_model = ?, observed_provider = null, observed_model = null,
        usage_json = null, thinking = ?, execution_policy = ?, latest_response = null, error = null, updated_at = ?
       where id = ? and status not in ('starting', 'running')`,
    ).run(input.runId, input.model ?? null, input.requestedModel ?? null, input.model ?? null, input.thinking ?? null, input.executionPolicy, now, id);
    if (result.changes !== 1) throw new Error(`Subagent ${id} is already starting or running.`);
    return this.getRequired(id);
  }

  claimRun(
    id: string,
    runId: string,
    schedulerKind: LocalAgentSchedulerKind,
    schedulerHandle: string,
  ): LocalAgentRecord {
    const now = new Date().toISOString();
    const result = this.database.sqlite.prepare(
      `update local_agent_sessions set
        status = 'running', scheduler_kind = ?, scheduler_handle = ?, updated_at = ?
       where id = ? and run_id = ? and status = 'starting'`,
    ).run(schedulerKind, schedulerHandle, now, id, runId);
    if (result.changes !== 1) throw new Error(`Subagent run conflict while claiming ${id}/${runId}.`);
    return this.getRequired(id);
  }

  completeRun(
    id: string,
    runId: string,
    input: {
      providerSessionId?: string;
      latestResponse: string;
      observedProvider?: string;
      observedModel?: string;
      usage?: LocalAgentUsage;
    },
  ): LocalAgentRecord {
    const now = new Date().toISOString();
    const result = this.database.sqlite.prepare(
      `update local_agent_sessions set
        status = 'idle', provider_session_id = ?, latest_response = ?, observed_provider = ?, observed_model = ?, usage_json = ?, error = null, updated_at = ?
       where id = ? and run_id = ? and status = 'running'`,
    ).run(
      input.providerSessionId ?? null,
      input.latestResponse,
      input.observedProvider ?? null,
      input.observedModel ?? null,
      input.usage ? JSON.stringify(input.usage) : null,
      now,
      id,
      runId,
    );
    if (result.changes !== 1) throw new Error(`Subagent run conflict while completing ${id}/${runId}.`);
    return this.getRequired(id);
  }

  failRun(id: string, runId: string, error: string): LocalAgentRecord {
    const now = new Date().toISOString();
    const result = this.database.sqlite.prepare(
      `update local_agent_sessions set status = 'error', error = ?, updated_at = ?
       where id = ? and run_id = ? and status in ('starting', 'running')`,
    ).run(error, now, id, runId);
    if (result.changes !== 1) throw new Error(`Subagent run conflict while failing ${id}/${runId}.`);
    return this.getRequired(id);
  }

  stopRun(id: string, runId: string | undefined, reason: string): LocalAgentRecord {
    const now = new Date().toISOString();
    const result = this.database.sqlite.prepare(
      `update local_agent_sessions set status = 'stopped', error = ?, updated_at = ?
       where id = ? and (? is null or run_id = ?) and status in ('starting', 'running')`,
    ).run(reason, now, id, runId ?? null, runId ?? null);
    if (result.changes !== 1) {
      const current = this.getRequired(id);
      if (current.status === "stopped") return current;
      throw new Error(`Subagent run conflict while stopping ${id}/${runId ?? "unknown"}.`);
    }
    return this.getRequired(id);
  }

  listActive(scope: LocalAgentListScope = {}): LocalAgentRecord[] {
    return this.list(scope).filter((record) => record.status === "starting" || record.status === "running");
  }

  listChildren(parentAgentId: string): LocalAgentRecord[] {
    return (this.database.sqlite.prepare(
      "select * from local_agent_sessions where parent_agent_id = ? order by created_at",
    ).all(parentAgentId) as LocalAgentRow[]).map(rowToLocalAgentRecord);
  }

  pruneCompleted(input: { olderThan: Date; maxRecords: number }): number {
    const terminal = "status in ('idle', 'error', 'stopped')";
    const expired = this.database.sqlite.prepare(
      `delete from local_agent_sessions where ${terminal} and updated_at < ?`,
    ).run(input.olderThan.toISOString()).changes;
    const overflow = this.database.sqlite.prepare(
      `select id from local_agent_sessions where ${terminal}
       order by updated_at desc limit -1 offset ?`,
    ).all(input.maxRecords) as Array<{ id: string }>;
    let overflowDeleted = 0;
    const remove = this.database.sqlite.prepare("delete from local_agent_sessions where id = ?");
    for (const row of overflow) overflowDeleted += remove.run(row.id).changes;
    return expired + overflowDeleted;
  }

  recoverInterruptedInProcess(currentBootId: string): LocalAgentRecord[] {
    const active = this.listActive().filter(
      (record) => record.status === "running"
        && record.schedulerKind === "in_process"
        && record.schedulerHandle !== currentBootId,
    );
    return active.map((record) => this.failRun(record.id, record.runId!, "In-process scheduler stopped before the run completed."));
  }

  recoverStaleStarting(olderThan: Date): LocalAgentRecord[] {
    return this.listActive()
      .filter((record) => record.status === "starting" && new Date(record.updatedAt) < olderThan)
      .map((record) => this.failRun(record.id, record.runId!, "Scheduler did not claim the run before the dispatch deadline."));
  }

  private getById(id: string): LocalAgentRecord | undefined {
    const row = this.database.sqlite
      .prepare("select * from local_agent_sessions where id = ?")
      .get(id) as LocalAgentRow | undefined;
    return row ? rowToLocalAgentRecord(row) : undefined;
  }

  private getRequired(id: string): LocalAgentRecord {
    const record = this.getById(id);
    if (!record) throw new Error(`Unknown subagent id: ${id}`);
    return record;
  }
}

export function createLocalAgentStore(config: ServerConfig): LocalAgentStore {
  return new LocalAgentStore(config.stateDir);
}

function rowToLocalAgentRecord(row: LocalAgentRow): LocalAgentRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id ?? undefined,
    workspaceRoot: row.workspace_root,
    profileName: row.profile_name,
    provider: row.provider,
    model: row.model ?? undefined,
    requestedModel: row.requested_model ?? undefined,
    acceptedModel: row.accepted_model ?? row.model ?? undefined,
    observedProvider: row.observed_provider ?? undefined,
    observedModel: row.observed_model ?? undefined,
    usage: row.usage_json ? JSON.parse(row.usage_json) as LocalAgentUsage : undefined,
    thinking: row.thinking ?? undefined,
    executionPolicy: readExecutionPolicy(row.execution_policy),
    parentAgentId: row.parent_agent_id ?? undefined,
    purpose: readPurpose(row.purpose),
    runId: row.run_id ?? undefined,
    schedulerKind: readSchedulerKind(row.scheduler_kind),
    schedulerHandle: row.scheduler_handle ?? undefined,
    providerSessionId: row.provider_session_id ?? undefined,
    status: readStatus(row.status),
    latestResponse: row.latest_response ?? undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readPurpose(value: string | null): LocalAgentRecord["purpose"] {
  if (value === "implementation" || value === "acceptance" || value === "repair" || value === "exploration") return value;
  return undefined;
}

function readSchedulerKind(value: string | null): LocalAgentSchedulerKind | undefined {
  return value === "in_process" || value === "detached" ? value : undefined;
}

function readStatus(status: string): LocalAgentStatus {
  if (
    status === "starting" ||
    status === "running" ||
    status === "idle" ||
    status === "error" ||
    status === "stopped"
  ) {
    return status;
  }
  return "error";
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}
