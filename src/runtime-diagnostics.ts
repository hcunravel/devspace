import { openDatabase } from "./db/client.js";

export interface RuntimeDiagnostics {
  process: { uptimeSeconds: number; rssMb: number; heapUsedMb: number };
  workflow: { activeTasks: number; activeWriters: number };
  agents: {
    active: number;
    failed: number;
    retained: number;
    workflowActive: number;
    workflowFailed: number;
    workflowRetained: number;
  };
}

export function collectRuntimeDiagnostics(stateDir: string): RuntimeDiagnostics {
  const memory = process.memoryUsage();
  const database = openDatabase(stateDir);
  try {
    return {
      process: {
        uptimeSeconds: Math.round(process.uptime()),
        rssMb: bytesToMb(memory.rss),
        heapUsedMb: bytesToMb(memory.heapUsed),
      },
      workflow: {
        activeTasks: count(database.sqlite, "workflow_tasks", "status in ('queued', 'active', 'blocked')"),
        activeWriters: count(database.sqlite, "workflow_work_sessions", "mode = 'writer' and status = 'active'"),
      },
      agents: {
        active: count(database.sqlite, "local_agent_sessions", "status in ('starting', 'running')"),
        failed: count(database.sqlite, "local_agent_sessions", "status = 'error'"),
        retained: count(database.sqlite, "local_agent_sessions", "1 = 1"),
        workflowActive: count(
          database.sqlite,
          "workflow_agent_calls",
          "status in ('starting', 'running')",
        ),
        workflowFailed: count(database.sqlite, "workflow_agent_calls", "status = 'failed'"),
        workflowRetained: count(database.sqlite, "workflow_agent_calls", "1 = 1"),
      },
    };
  } finally {
    database.close();
  }
}

function count(
  sqlite: ReturnType<typeof openDatabase>["sqlite"],
  table:
    | "workflow_tasks"
    | "workflow_work_sessions"
    | "local_agent_sessions"
    | "workflow_agent_calls",
  where: string,
): number {
  const row = sqlite.prepare(`select count(*) as count from ${table} where ${where}`).get() as { count: number };
  return row.count;
}

function bytesToMb(bytes: number): number {
  return Math.round(bytes / 1024 / 1024 * 10) / 10;
}
