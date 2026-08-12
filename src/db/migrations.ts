import type Database from "better-sqlite3";

interface Migration {
  version: number;
  name: string;
  up(sqlite: Database.Database): void;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "workspace-state",
    up: migrateWorkspaceState,
  },
  {
    version: 2,
    name: "oauth-state",
    up: migrateOAuthState,
  },
  {
    version: 3,
    name: "local-agent-sessions",
    up: migrateLocalAgentSessions,
  },
  {
    version: 4,
    name: "local-agent-execution-policy",
    up: migrateLocalAgentExecutionPolicy,
  },
  {
    version: 5,
    name: "local-agent-run-lifecycle",
    up: migrateLocalAgentRunLifecycle,
  },
  {
    version: 6,
    name: "durable-workflow-state",
    up: migrateDurableWorkflowState,
  },
  {
    version: 7,
    name: "workflow-control-plane",
    up: migrateWorkflowControlPlane,
  },
  {
    version: 8,
    name: "local-agent-workflow-lineage",
    up: migrateLocalAgentWorkflowLineage,
  },
  {
    version: 9,
    name: "workflow-implementation-route",
    up: migrateWorkflowImplementationRoute,
  },
  {
    version: 10,
    name: "workflow-run-ledger",
    up: migrateWorkflowRunLedger,
  },
  {
    version: 11,
    name: "workflow-task-quota-budget",
    up: migrateWorkflowTaskQuotaBudget,
  },
  {
    version: 12,
    name: "controlled-dynamic-workflow",
    up: migrateControlledDynamicWorkflow,
  },
  {
    version: 13,
    name: "workflow-agent-call-ledger",
    up: migrateWorkflowAgentCallLedger,
  },
  {
    version: 14,
    name: "workspace-conversation-bindings",
    up: migrateWorkspaceConversationBindings,
  },
  {
    version: 15,
    name: "local-agent-model-observability",
    up: migrateLocalAgentModelObservability,
  },
];

export function migrateDatabase(sqlite: Database.Database): void {
  const migrate = sqlite.transaction(() => {
    sqlite.exec(`
      create table if not exists devspace_schema_migrations (
        version integer primary key,
        name text not null,
        applied_at text not null
      );
    `);

    const applied = new Set(
      (
        sqlite.prepare("select version from devspace_schema_migrations").all() as Array<{
          version: number;
        }>
      ).map((row) => row.version),
    );
    const recordMigration = sqlite.prepare(
      "insert into devspace_schema_migrations (version, name, applied_at) values (?, ?, ?)",
    );

    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;
      migration.up(sqlite);
      recordMigration.run(migration.version, migration.name, new Date().toISOString());
    }
  });

  migrate.immediate();
}

function migrateWorkspaceState(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_sessions (
      id text primary key,
      root text not null,
      status text not null default 'active',
      mode text not null default 'checkout',
      source_root text,
      base_ref text,
      base_sha text,
      managed text not null default 'false',
      created_at text not null,
      last_used_at text not null
    );

    create index if not exists workspace_sessions_root_idx
      on workspace_sessions(root, last_used_at desc);

    create index if not exists workspace_sessions_status_idx
      on workspace_sessions(status, last_used_at desc);

    create table if not exists loaded_agent_files (
      workspace_session_id text not null,
      path text not null,
      content_hash text not null,
      content text not null,
      loaded_at text not null,
      last_seen_at text not null,
      primary key (workspace_session_id, path),
      foreign key (workspace_session_id)
        references workspace_sessions(id)
        on delete cascade
    );

    create index if not exists loaded_agent_files_path_idx
      on loaded_agent_files(path);
  `);

  addColumnIfMissing(sqlite, "workspace_sessions", "mode", "text not null default 'checkout'");
  addColumnIfMissing(sqlite, "workspace_sessions", "source_root", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "base_ref", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "base_sha", "text");
  addColumnIfMissing(sqlite, "workspace_sessions", "managed", "text not null default 'false'");
}

function migrateOAuthState(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists oauth_clients (
      client_id text primary key,
      client_json text not null,
      issued_at integer not null
    );

    create index if not exists oauth_clients_issued_at_idx
      on oauth_clients(issued_at desc);

    create table if not exists oauth_access_tokens (
      token_hash text primary key,
      client_id text not null,
      scopes_json text not null,
      expires_at integer not null,
      resource text,
      foreign key (client_id) references oauth_clients(client_id) on delete cascade
    );

    create index if not exists oauth_access_tokens_client_id_idx
      on oauth_access_tokens(client_id);

    create index if not exists oauth_access_tokens_expires_at_idx
      on oauth_access_tokens(expires_at);

    create table if not exists oauth_refresh_tokens (
      token_hash text primary key,
      client_id text not null,
      scopes_json text not null,
      expires_at integer not null,
      resource text,
      foreign key (client_id) references oauth_clients(client_id) on delete cascade
    );

    create index if not exists oauth_refresh_tokens_client_id_idx
      on oauth_refresh_tokens(client_id);

    create index if not exists oauth_refresh_tokens_expires_at_idx
      on oauth_refresh_tokens(expires_at);
  `);
}

function migrateLocalAgentSessions(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists local_agent_sessions (
      id text primary key,
      workspace_id text,
      workspace_root text not null,
      profile_name text not null,
      provider text not null,
      model text,
      thinking text,
      provider_session_id text,
      status text not null,
      latest_response text,
      error text,
      created_at text not null,
      updated_at text not null
    );

    create index if not exists local_agent_sessions_workspace_id_idx
      on local_agent_sessions(workspace_id, updated_at desc);

    create index if not exists local_agent_sessions_workspace_root_idx
      on local_agent_sessions(workspace_root, updated_at desc);

    create index if not exists local_agent_sessions_provider_session_id_idx
      on local_agent_sessions(provider_session_id);
  `);

  addColumnIfMissing(sqlite, "local_agent_sessions", "thinking", "text");
}

function migrateLocalAgentExecutionPolicy(sqlite: Database.Database): void {
  addColumnIfMissing(
    sqlite,
    "local_agent_sessions",
    "execution_policy",
    "text not null default 'read_only'",
  );
}

function migrateLocalAgentRunLifecycle(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "local_agent_sessions", "run_id", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "scheduler_kind", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "scheduler_handle", "text");
}

function migrateLocalAgentWorkflowLineage(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "local_agent_sessions", "parent_agent_id", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "purpose", "text");
  sqlite.exec(`create index if not exists local_agent_sessions_parent_idx
    on local_agent_sessions(parent_agent_id, created_at)`);
}

function migrateLocalAgentModelObservability(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "local_agent_sessions", "requested_model", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "accepted_model", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "observed_provider", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "observed_model", "text");
  addColumnIfMissing(sqlite, "local_agent_sessions", "usage_json", "text");
  sqlite.prepare("update local_agent_sessions set accepted_model = model where accepted_model is null and model is not null").run();
}

function migrateWorkflowImplementationRoute(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, "workflow_work_sessions", "implementation_route", "text not null default 'direct'");
  addColumnIfMissing(sqlite, "workflow_tasks", "lineage_status", "text not null default 'legacy'");
}

function migrateWorkflowRunLedger(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workflow_runs (
      id text primary key,
      task_id text not null references workflow_tasks(id) on delete cascade,
      work_session_id text not null unique references workflow_work_sessions(id) on delete cascade,
      workspace_id text not null,
      workspace_root text not null,
      requested_route text not null check(requested_route in ('direct', 'delegated', 'adaptive')),
      actual_route text check(actual_route in ('direct', 'delegated')),
      status text not null check(status in ('active', 'accepting', 'accepted', 'failed', 'committed', 'cancelled')),
      baseline_json text not null,
      acceptance_path text,
      commit_sha text,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists workflow_runs_task_idx
      on workflow_runs(task_id, updated_at desc);
    create index if not exists workflow_runs_workspace_idx
      on workflow_runs(workspace_id, updated_at desc);

    create table if not exists workflow_run_events (
      id integer primary key autoincrement,
      run_id text not null references workflow_runs(id) on delete cascade,
      sequence integer not null,
      kind text not null,
      payload_json text not null,
      created_at text not null,
      unique(run_id, sequence)
    );
    create index if not exists workflow_run_events_run_idx
      on workflow_run_events(run_id, sequence);
  `);
}

function migrateWorkflowTaskQuotaBudget(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workflow_task_quota_budgets (
      task_id text primary key references workflow_tasks(id) on delete cascade,
      work_session_id text references workflow_work_sessions(id) on delete set null,
      status text not null check(status in ('ready', 'caution', 'blocked', 'unavailable', 'completed', 'failed')),
      assessment_json text not null,
      created_at text not null,
      updated_at text not null
    );
    create index if not exists workflow_task_quota_budgets_session_idx
      on workflow_task_quota_budgets(work_session_id, updated_at desc);
  `);
}

function migrateControlledDynamicWorkflow(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workflow_run_plans (
      run_id text primary key references workflow_runs(id) on delete cascade,
      payload_json text not null,
      revision integer not null,
      created_at text not null,
      updated_at text not null
    );
  `);
}

function migrateWorkflowAgentCallLedger(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workflow_agent_calls (
      id text primary key,
      workflow_run_id text not null references workflow_runs(id) on delete cascade,
      call_index integer not null,
      local_agent_id text,
      local_run_id text not null unique,
      purpose text not null check(purpose in ('implementation', 'acceptance', 'repair', 'exploration')),
      provider text not null,
      profile_name text not null,
      model text,
      thinking text,
      status text not null check(status in ('starting', 'running', 'completed', 'failed', 'cancelled')),
      error_code text,
      error_message text,
      result_bytes integer,
      created_at text not null,
      updated_at text not null,
      unique(workflow_run_id, call_index)
    );
    create index if not exists workflow_agent_calls_run_idx
      on workflow_agent_calls(workflow_run_id, call_index);
    create index if not exists workflow_agent_calls_agent_idx
      on workflow_agent_calls(local_agent_id, updated_at desc);
  `);
}

function migrateWorkspaceConversationBindings(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workspace_conversation_bindings (
      conversation_scope_id text not null,
      target_key text not null,
      workspace_session_id text not null,
      created_at text not null,
      last_used_at text not null,
      primary key (conversation_scope_id, target_key),
      foreign key (workspace_session_id)
        references workspace_sessions(id)
        on delete cascade
    );

    create index if not exists workspace_conversation_bindings_workspace_idx
      on workspace_conversation_bindings(workspace_session_id);
  `);
}

function migrateDurableWorkflowState(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists workflow_states (
      workspace_key text not null,
      kind text not null check(kind in ('plan', 'goal')),
      revision integer not null,
      payload_json text not null,
      updated_at text not null,
      primary key (workspace_key, kind)
    );
  `);
}

function migrateWorkflowControlPlane(sqlite: Database.Database): void {
  sqlite.exec(`
    create table if not exists product_lines (
      id text primary key,
      slug text not null unique,
      name text not null,
      description text not null default '',
      status text not null check(status in ('active', 'archived')),
      revision integer not null,
      created_at text not null,
      updated_at text not null
    );

    create table if not exists product_line_workspaces (
      product_line_id text not null references product_lines(id) on delete cascade,
      workspace_id text not null,
      workspace_root text not null,
      is_default integer not null default 0,
      created_at text not null,
      primary key (product_line_id, workspace_id)
    );

    create table if not exists workflow_goals (
      id text primary key,
      product_line_id text not null references product_lines(id) on delete cascade,
      payload_json text not null,
      status text not null check(status in ('active', 'blocked', 'completed', 'archived')),
      revision integer not null,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists workflow_goals_one_active
      on workflow_goals(product_line_id) where status = 'active';

    create table if not exists workflow_milestones (
      id text primary key,
      product_line_id text not null references product_lines(id) on delete cascade,
      goal_id text not null references workflow_goals(id) on delete cascade,
      title text not null,
      outcome text not null,
      acceptance_json text not null,
      status text not null check(status in ('draft', 'active', 'blocked', 'completed', 'archived')),
      revision integer not null,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists workflow_milestones_one_active
      on workflow_milestones(product_line_id) where status = 'active';

    create table if not exists workflow_plans (
      id text primary key,
      milestone_id text not null unique references workflow_milestones(id) on delete cascade,
      payload_json text not null,
      revision integer not null,
      created_at text not null,
      updated_at text not null
    );

    create table if not exists workflow_tasks (
      id text primary key,
      plan_id text not null references workflow_plans(id) on delete cascade,
      title text not null,
      scope_json text not null,
      plan_step_ids_json text not null,
      status text not null check(status in ('queued', 'active', 'blocked', 'completed', 'archived')),
      revision integer not null,
      created_at text not null,
      updated_at text not null
    );

    create table if not exists workflow_work_sessions (
      id text primary key,
      task_id text not null references workflow_tasks(id) on delete cascade,
      workspace_id text not null,
      workspace_root text not null,
      mode text not null check(mode in ('read_only', 'writer')),
      status text not null check(status in ('active', 'checkpointed', 'handed_off', 'closed', 'expired')),
      lease_expires_at text,
      revision integer not null,
      created_at text not null,
      updated_at text not null
    );
    create unique index if not exists workflow_sessions_one_writer
      on workflow_work_sessions(task_id) where mode = 'writer' and status = 'active';

    create table if not exists workflow_checkpoints (
      id text primary key,
      task_id text not null references workflow_tasks(id) on delete cascade,
      work_session_id text references workflow_work_sessions(id) on delete set null,
      reason text not null,
      deterministic_json text not null,
      summary_json text not null,
      created_at text not null
    );

    create table if not exists workflow_events (
      id integer primary key autoincrement,
      product_line_id text,
      entity_type text not null,
      entity_id text not null,
      event_type text not null,
      payload_json text not null,
      created_at text not null
    );
    create index if not exists workflow_events_entity_idx
      on workflow_events(entity_type, entity_id, id desc);
  `);
}

function addColumnIfMissing(
  sqlite: Database.Database,
  table: "workspace_sessions" | "local_agent_sessions" | "workflow_work_sessions" | "workflow_tasks",
  column: string,
  definition: string,
): void {
  const columns = sqlite.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((existingColumn) => existingColumn.name === column)) return;

  sqlite.exec(`alter table ${table} add column ${column} ${definition}`);
}
