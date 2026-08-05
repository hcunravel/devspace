import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "./config.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { createMcpServer } from "./server.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { WorkspaceRegistry } from "./workspaces.js";

test("open_workspace reuses ChatGPT checkout context without skipping workflow preparation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-server-conversation-"));
  const project = join(root, "project");
  await mkdir(project);
  await writeFile(join(project, "AGENTS.md"), "project instructions\n");
  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: join(root, "config"),
    DEVSPACE_STATE_DIR: join(root, "state"),
    DEVSPACE_ALLOWED_ROOTS: root,
    DEVSPACE_WORKTREE_ROOT: join(root, "worktrees"),
    DEVSPACE_AGENT_DIR: join(root, "agent"),
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    DEVSPACE_SUBAGENTS: "false",
    PORT: "1",
  });
  const store = new SqliteWorkspaceStore(config.stateDir);
  const processes = new ProcessSessionManager();
  const server = createMcpServer(
    config,
    new WorkspaceRegistry(config, store),
    createReviewCheckpointManager(),
    processes,
    [],
  );
  const client = new Client({ name: "conversation-reuse-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  t.after(async () => {
    await client.close();
    await server.close();
    processes.shutdown();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const callOpen = (request: string) => client.callTool({
    name: "open_workspace",
    arguments: { path: project, request, intent: "discuss" },
    _meta: { "openai/session": "chat-1" },
  });
  const first = await callOpen("Inspect architecture");
  const repeated = await callOpen("Now inspect the tests");
  const firstStructured = first.structuredContent as Record<string, unknown>;
  const repeatedStructured = repeated.structuredContent as Record<string, unknown>;

  assert.equal(repeatedStructured.workspaceId, firstStructured.workspaceId);
  assert.ok(Array.isArray(firstStructured.agentsFiles));
  assert.equal(repeatedStructured.agentsFiles, undefined);
  assert.ok(repeatedStructured.preparation);
  assert.ok(repeatedStructured.routingDecision);
  assert.equal("workspaceReused" in repeatedStructured, false);
  assert.equal("includeBootstrapContext" in repeatedStructured, false);

  const text = (repeated.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  assert.match(text, /Workspace already open as/);
  assert.match(text, /Workflow preparation:/);
  assert.match(text, /Implementation routing:/);
});
