import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "./config.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { WorkspaceRegistry } from "./workspaces.js";

test("conversation checkout reuse is stable, scoped, concurrent, and persistent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-conversation-workspace-"));
  const project = join(root, "project");
  const otherProject = join(root, "other-project");
  await mkdir(project);
  await mkdir(otherProject);
  await writeFile(join(project, "AGENTS.md"), "project instructions\n");
  await writeFile(join(otherProject, "AGENTS.md"), "other instructions\n");

  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: join(root, "config"),
    DEVSPACE_STATE_DIR: join(root, "state"),
    DEVSPACE_ALLOWED_ROOTS: root,
    DEVSPACE_WORKTREE_ROOT: join(root, "worktrees"),
    DEVSPACE_AGENT_DIR: join(root, "agent"),
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    PORT: "1",
  });
  let store = new SqliteWorkspaceStore(config.stateDir);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const registry = new WorkspaceRegistry(config, store);
  const first = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  const repeated = await registry.openWorkspace(project, { conversationScopeId: "chat-1" });
  assert.match(first.workspace.id, /^ws_[0-9a-f]{10}$/);
  assert.equal(repeated.workspace.id, first.workspace.id);
  assert.equal(first.workspaceReused, false);
  assert.equal(first.includeBootstrapContext, true);
  assert.equal(repeated.workspaceReused, true);
  assert.equal(repeated.includeBootstrapContext, false);

  const otherConversation = await registry.openWorkspace(project, {
    conversationScopeId: "chat-2",
  });
  assert.notEqual(otherConversation.workspace.id, first.workspace.id);

  const otherProjectOpen = await registry.openWorkspace(otherProject, {
    conversationScopeId: "chat-1",
  });
  assert.notEqual(otherProjectOpen.workspace.id, first.workspace.id);

  const unscopedFirst = await registry.openWorkspace(project);
  const unscopedSecond = await registry.openWorkspace(project);
  assert.notEqual(unscopedFirst.workspace.id, unscopedSecond.workspace.id);

  const concurrentProject = join(root, "concurrent");
  await mkdir(concurrentProject);
  await writeFile(join(concurrentProject, "AGENTS.md"), "concurrent instructions\n");
  const concurrent = await Promise.all([
    registry.openWorkspace(concurrentProject, { conversationScopeId: "chat-1" }),
    registry.openWorkspace(concurrentProject, { conversationScopeId: "chat-1" }),
  ]);
  assert.equal(concurrent[0].workspace.id, concurrent[1].workspace.id);
  assert.equal(concurrent.filter((context) => context.includeBootstrapContext).length, 1);

  store.close();
  store = new SqliteWorkspaceStore(config.stateDir);
  const restoredRegistry = new WorkspaceRegistry(config, store);
  const restored = await restoredRegistry.openWorkspace(project, {
    conversationScopeId: "chat-1",
  });
  assert.equal(restored.workspace.id, first.workspace.id);

  assert.throws(
    () => restoredRegistry.getWorkspace("ws_missing"),
    /Open the target project or worktree again and continue with the new workspaceId/,
  );
  assert.equal(restored.includeBootstrapContext, false);
});
