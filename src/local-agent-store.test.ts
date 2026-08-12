import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalAgentStore } from "./local-agent-store.js";

const root = mkdtempSync(join(tmpdir(), "devspace-local-agent-store-test-"));
const stores: LocalAgentStore[] = [];

try {
  const store = new LocalAgentStore(root);
  stores.push(store);
  const created = store.create({
    workspaceId: "ws_1",
    workspaceRoot: join(root, "project"),
    profileName: "reviewer",
    provider: "codex",
    executionPolicy: "read_only",
    model: "gpt-5.4",
    requestedModel: "gpt-5.4",
    thinking: "high",
  });

  assert.match(created.id, /^agt_[a-f0-9]{8}$/);
  assert.equal(created.status, "starting");
  assert.equal(store.get(created.id)?.thinking, "high");
  assert.equal(store.get(created.id)?.requestedModel, "gpt-5.4");
  assert.equal(store.get(created.id)?.acceptedModel, "gpt-5.4");
  assert.equal(store.get(created.id)?.profileName, "reviewer");
  assert.equal(store.get(created.id.slice(0, 7))?.id, created.id);

  const updated = store.update(created.id, {
    status: "idle",
    latestResponse: "done",
    providerSessionId: "thread_123",
    thinking: "medium",
    observedProvider: "codex",
    observedModel: "gpt-5.4-2026-08-01",
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
  });

  assert.equal(updated.status, "idle");
  assert.equal(updated.thinking, "medium");
  assert.equal(store.get("thread_123")?.id, created.id);
  assert.equal(store.get(created.id)?.thinking, "medium");
  assert.equal(store.get(created.id)?.observedModel, "gpt-5.4-2026-08-01");
  assert.equal(store.get(created.id)?.usage?.totalTokens, 25);
  assert.equal(store.update(created.id, { latestResponse: undefined }).latestResponse, undefined);
  assert.deepEqual(
    store.list({ workspaceRoot: join(root, "project") }).map((agent) => agent.latestResponse),
    [undefined],
  );
  assert.deepEqual(store.list({ workspaceId: "ws_1" }).map((agent) => agent.id), [created.id]);
  assert.deepEqual(store.list({ workspaceId: "ws_other" }), []);
  assert.deepEqual(store.list({ workspaceRoot: join(root, "other") }), []);

  const cancellable = store.create({
    workspaceId: "ws_1",
    workspaceRoot: join(root, "project"),
    profileName: "reviewer",
    provider: "codex",
    executionPolicy: "read_only",
    runId: "run-cancellable",
  });
  store.claimRun(cancellable.id, "run-cancellable", "in_process", "boot-test");
  const stopped = store.stopRun(cancellable.id, "run-cancellable", "Cancelled by test.");
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.error, "Cancelled by test.");

  const otherStore = new LocalAgentStore(root);
  stores.push(otherStore);
  const createdFromOtherStore = otherStore.create({
    workspaceId: "ws_1",
    workspaceRoot: join(root, "project"),
    profileName: "explorer",
    provider: "claude",
    executionPolicy: "read_only",
    parentAgentId: created.id,
    purpose: "acceptance",
  });

  assert.equal(createdFromOtherStore.parentAgentId, created.id);
  assert.equal(createdFromOtherStore.purpose, "acceptance");
  assert.deepEqual(store.listChildren(created.id).map((agent) => agent.id), [createdFromOtherStore.id]);
  assert.deepEqual(
    store.list({ workspaceId: "ws_1" }).map((agent) => agent.id).sort(),
    [created.id, cancellable.id, createdFromOtherStore.id].sort(),
  );
  const pruned = store.pruneCompleted({ olderThan: new Date(Date.now() + 1_000), maxRecords: 1 });
  assert.equal(pruned, 2);
  assert.equal(store.list({ workspaceId: "ws_1" }).length, 1);
} finally {
  for (const store of stores) {
    store.close();
  }
  rmSync(root, { recursive: true, force: true });
}
