import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const workspaceSessions = sqliteTable(
  "workspace_sessions",
  {
    id: text("id").primaryKey(),
    root: text("root").notNull(),
    status: text("status").notNull().default("active"),
    mode: text("mode").notNull().default("checkout"),
    sourceRoot: text("source_root"),
    baseRef: text("base_ref"),
    baseSha: text("base_sha"),
    managed: text("managed").notNull().default("false"),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at").notNull(),
  },
  (table) => [
    index("workspace_sessions_root_idx").on(table.root, table.lastUsedAt),
    index("workspace_sessions_status_idx").on(table.status, table.lastUsedAt),
  ],
);

export const loadedAgentFiles = sqliteTable(
  "loaded_agent_files",
  {
    workspaceSessionId: text("workspace_session_id")
      .notNull()
      .references(() => workspaceSessions.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    contentHash: text("content_hash").notNull(),
    content: text("content").notNull(),
    loadedAt: text("loaded_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceSessionId, table.path] }),
    index("loaded_agent_files_path_idx").on(table.path),
  ],
);

export const workspaceConversationBindings = sqliteTable(
  "workspace_conversation_bindings",
  {
    conversationScopeId: text("conversation_scope_id").notNull(),
    targetKey: text("target_key").notNull(),
    workspaceSessionId: text("workspace_session_id")
      .notNull()
      .references(() => workspaceSessions.id, { onDelete: "cascade" }),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.conversationScopeId, table.targetKey] }),
    index("workspace_conversation_bindings_workspace_idx").on(table.workspaceSessionId),
  ],
);

export const oauthClients = sqliteTable(
  "oauth_clients",
  {
    clientId: text("client_id").primaryKey(),
    clientJson: text("client_json").notNull(),
    issuedAt: integer("issued_at").notNull(),
  },
);

export const oauthAccessTokens = sqliteTable(
  "oauth_access_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    scopesJson: text("scopes_json").notNull(),
    expiresAt: integer("expires_at").notNull(),
    resource: text("resource"),
  },
);

export const oauthRefreshTokens = sqliteTable(
  "oauth_refresh_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: "cascade" }),
    scopesJson: text("scopes_json").notNull(),
    expiresAt: integer("expires_at").notNull(),
    resource: text("resource"),
  },
);

export const localAgentSessions = sqliteTable(
  "local_agent_sessions",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id"),
    workspaceRoot: text("workspace_root").notNull(),
    profileName: text("profile_name").notNull(),
    provider: text("provider").notNull(),
    model: text("model"),
    requestedModel: text("requested_model"),
    acceptedModel: text("accepted_model"),
    observedProvider: text("observed_provider"),
    observedModel: text("observed_model"),
    usageJson: text("usage_json"),
    thinking: text("thinking"),
    executionPolicy: text("execution_policy").notNull().default("read_only"),
    parentAgentId: text("parent_agent_id"),
    purpose: text("purpose"),
    runId: text("run_id"),
    schedulerKind: text("scheduler_kind"),
    schedulerHandle: text("scheduler_handle"),
    providerSessionId: text("provider_session_id"),
    status: text("status").notNull(),
    latestResponse: text("latest_response"),
    error: text("error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("local_agent_sessions_workspace_id_idx").on(table.workspaceId, table.updatedAt),
    index("local_agent_sessions_workspace_root_idx").on(table.workspaceRoot, table.updatedAt),
    index("local_agent_sessions_provider_session_id_idx").on(table.providerSessionId),
  ],
);

export const workflowStates = sqliteTable(
  "workflow_states",
  {
    workspaceKey: text("workspace_key").notNull(),
    kind: text("kind").notNull(),
    revision: integer("revision").notNull(),
    payloadJson: text("payload_json").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceKey, table.kind] })],
);

export const productLines = sqliteTable("product_lines", {
  id: text("id").primaryKey(), slug: text("slug").notNull().unique(), name: text("name").notNull(),
  description: text("description").notNull(), status: text("status").notNull(), revision: integer("revision").notNull(),
  createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const productLineWorkspaces = sqliteTable("product_line_workspaces", {
  productLineId: text("product_line_id").notNull(), workspaceId: text("workspace_id").notNull(),
  workspaceRoot: text("workspace_root").notNull(), isDefault: integer("is_default").notNull(), createdAt: text("created_at").notNull(),
}, (table) => [primaryKey({ columns: [table.productLineId, table.workspaceId] })]);

export const workflowGoals = sqliteTable("workflow_goals", {
  id: text("id").primaryKey(), productLineId: text("product_line_id").notNull(), payloadJson: text("payload_json").notNull(),
  status: text("status").notNull(), revision: integer("revision").notNull(), createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const workflowMilestones = sqliteTable("workflow_milestones", {
  id: text("id").primaryKey(), productLineId: text("product_line_id").notNull(), goalId: text("goal_id").notNull(),
  title: text("title").notNull(), outcome: text("outcome").notNull(), acceptanceJson: text("acceptance_json").notNull(),
  status: text("status").notNull(), revision: integer("revision").notNull(), createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const workflowPlans = sqliteTable("workflow_plans", {
  id: text("id").primaryKey(), milestoneId: text("milestone_id").notNull().unique(), payloadJson: text("payload_json").notNull(),
  revision: integer("revision").notNull(), createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const workflowTasks = sqliteTable("workflow_tasks", {
  id: text("id").primaryKey(), planId: text("plan_id").notNull(), title: text("title").notNull(), scopeJson: text("scope_json").notNull(),
  planStepIdsJson: text("plan_step_ids_json").notNull(), lineageStatus: text("lineage_status").notNull().default("legacy"),
  status: text("status").notNull(), revision: integer("revision").notNull(),
  createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const workflowWorkSessions = sqliteTable("workflow_work_sessions", {
  id: text("id").primaryKey(), taskId: text("task_id").notNull(), workspaceId: text("workspace_id").notNull(),
  workspaceRoot: text("workspace_root").notNull(), mode: text("mode").notNull(), status: text("status").notNull(),
  implementationRoute: text("implementation_route").notNull().default("direct"),
  leaseExpiresAt: text("lease_expires_at"), revision: integer("revision").notNull(), createdAt: text("created_at").notNull(), updatedAt: text("updated_at").notNull(),
});

export const workflowCheckpoints = sqliteTable("workflow_checkpoints", {
  id: text("id").primaryKey(), taskId: text("task_id").notNull(), workSessionId: text("work_session_id"), reason: text("reason").notNull(),
  deterministicJson: text("deterministic_json").notNull(), summaryJson: text("summary_json").notNull(), createdAt: text("created_at").notNull(),
});

export const workflowAgentCalls = sqliteTable(
  "workflow_agent_calls",
  {
    id: text("id").primaryKey(),
    workflowRunId: text("workflow_run_id").notNull(),
    callIndex: integer("call_index").notNull(),
    localAgentId: text("local_agent_id"),
    localRunId: text("local_run_id").notNull().unique(),
    purpose: text("purpose").notNull(),
    provider: text("provider").notNull(),
    profileName: text("profile_name").notNull(),
    model: text("model"),
    thinking: text("thinking"),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    resultBytes: integer("result_bytes"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("workflow_agent_calls_run_idx").on(table.workflowRunId, table.callIndex),
    index("workflow_agent_calls_agent_idx").on(table.localAgentId, table.updatedAt),
  ],
);

export type WorkspaceSessionRow = typeof workspaceSessions.$inferSelect;
export type NewWorkspaceSessionRow = typeof workspaceSessions.$inferInsert;
export type LoadedAgentFileRow = typeof loadedAgentFiles.$inferSelect;
export type NewLoadedAgentFileRow = typeof loadedAgentFiles.$inferInsert;
export type WorkspaceConversationBindingRow = typeof workspaceConversationBindings.$inferSelect;
export type NewWorkspaceConversationBindingRow = typeof workspaceConversationBindings.$inferInsert;
export type LocalAgentSessionRow = typeof localAgentSessions.$inferSelect;
export type NewLocalAgentSessionRow = typeof localAgentSessions.$inferInsert;
