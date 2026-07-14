import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { LocalAgentSessionRunner } from "./local-agent-session-runner.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { createMcpServer } from "./server.js";
import { WorkspaceRegistry } from "./workspaces.js";

const root = await mkdtemp(join(tmpdir(), "devspace-server-runtime-"));
try {
  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: join(root, "config"),
    DEVSPACE_STATE_DIR: join(root, "state"),
    DEVSPACE_ALLOWED_ROOTS: root,
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
  });
  const bootId = "shared-service-boot";
  const runner = new LocalAgentSessionRunner(config);
  const store = new LocalAgentStore(config.stateDir);
  const active = store.create({
    workspaceRoot: root,
    profileName: "codex-worker",
    provider: "codex",
    executionPolicy: "workspace_write",
    runId: "active-run",
  });
  store.claimRun(active.id, "active-run", "in_process", bootId);
  store.close();

  const processes = new ProcessSessionManager();
  const workspaces = new WorkspaceRegistry(config);
  const checkpoints = createReviewCheckpointManager();
  createMcpServer(config, workspaces, checkpoints, processes, [], { bootId, runner });
  createMcpServer(config, workspaces, checkpoints, processes, [], { bootId, runner });

  const verify = new LocalAgentStore(config.stateDir);
  assert.equal(verify.get(active.id)?.status, "running");
  verify.close();
  processes.shutdown();
} finally {
  await rm(root, { recursive: true, force: true });
}
