import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { LocalAgentSessionRunner, type ScheduledLocalAgentRun } from "./local-agent-session-runner.js";
import { LocalAgentStore } from "./local-agent-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-session-runner-test-"));

try {
  const configDir = join(root, "config");
  const workspaceRoot = join(root, "workspace");
  await mkdir(join(workspaceRoot, ".devspace", "agents"), { recursive: true });
  await writeFile(join(workspaceRoot, ".devspace", "agents", "reviewer.md"), [
    "---",
    "name: reviewer",
    "description: Read-only reviewer.",
    "provider: codex",
    "model: test-model",
    "thinking: high",
    "access: read_only",
    "---",
    "Review carefully.",
  ].join("\n"));
  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: configDir,
    DEVSPACE_ALLOWED_ROOTS: workspaceRoot,
    DEVSPACE_SUBAGENTS: "1",
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
  });
  const calls: Array<{ provider: string; prompt: string; access: string }> = [];
  const runner = new LocalAgentSessionRunner(config, {
    assertProviderAvailable: () => {},
    runProvider: async (provider, input) => {
      calls.push({ provider, prompt: input.prompt, access: input.executionPolicy });
      return {
        provider,
        providerSessionId: "provider-session",
        finalResponse: "done",
        items: [],
        observedModel: "test-model-observed",
        usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      };
    },
  });
  let scheduled: ScheduledLocalAgentRun | undefined;
  const record = await runner.start({
    workspaceId: "ws_1",
    workspaceRoot,
    target: "reviewer",
    prompt: "Inspect it.",
  }, {
    kind: "in_process",
    schedule(run) { scheduled = run; },
  });
  assert.equal(record.status, "starting");
  assert.equal(record.executionPolicy, "read_only");
  assert.ok(scheduled);

  const completed = await runner.execute({
    agentId: scheduled!.agentId,
    runId: scheduled!.runId,
    prompt: scheduled!.prompt,
    schedulerKind: "in_process",
    schedulerHandle: "boot-1",
  });
  assert.equal(completed.status, "idle");
  assert.equal(completed.latestResponse, "done");
  assert.equal(completed.acceptedModel, "test-model");
  assert.equal(completed.observedProvider, "codex");
  assert.equal(completed.observedModel, "test-model-observed");
  assert.equal(completed.usage?.totalTokens, 15);
  assert.deepEqual(calls, [{
    provider: "codex",
    prompt: "Review carefully.\n\nTask:\nInspect it.",
    access: "read_only",
  }]);

  await assert.rejects(
    () => runner.start({ workspaceRoot: join(root, "other"), target: record.id, prompt: "continue" }, {
      kind: "in_process",
      schedule() {},
    }),
    /different workspace/,
  );

  let second: ScheduledLocalAgentRun | undefined;
  await runner.start({ workspaceRoot, target: record.id, prompt: "continue" }, {
    kind: "in_process",
    schedule(run) { second = run; },
  });
  await assert.rejects(
    () => runner.start({ workspaceRoot, target: record.id, prompt: "overlap" }, {
      kind: "in_process",
      schedule() {},
    }),
    /already starting or running/,
  );
  const store = new LocalAgentStore(config.stateDir);
  assert.throws(
    () => store.completeRun(record.id, scheduled!.runId, { latestResponse: "late" }),
    /run conflict/,
  );
  store.failRun(record.id, second!.runId, "test cleanup");
  store.close();

  await assert.rejects(
    () => runner.start({ workspaceRoot, target: record.id, prompt: "schedule" }, {
      kind: "in_process",
      schedule() { throw new Error("dispatch unavailable"); },
    }),
    /Scheduler failed: dispatch unavailable/,
  );
  const scheduleFailureStore = new LocalAgentStore(config.stateDir);
  const failedSchedule = scheduleFailureStore.get(record.id);
  scheduleFailureStore.close();
  assert.equal(failedSchedule?.status, "error");
  assert.match(failedSchedule?.error ?? "", /Scheduler failed/);

  const recoveryStore = new LocalAgentStore(config.stateDir);
  const interrupted = recoveryStore.create({
    workspaceRoot,
    profileName: "reviewer",
    provider: "codex",
    executionPolicy: "read_only",
    runId: "run-interrupted",
  });
  recoveryStore.claimRun(interrupted.id, "run-interrupted", "in_process", "old-boot");
  const detached = recoveryStore.create({
    workspaceRoot,
    profileName: "reviewer",
    provider: "codex",
    executionPolicy: "read_only",
    runId: "run-detached",
  });
  recoveryStore.claimRun(detached.id, "run-detached", "detached", "999999");
  recoveryStore.close();
  assert.equal(runner.recoverInterruptedInProcess("new-boot")[0]?.status, "error");
  assert.equal(runner.recoverInterruptedDetached((record) => record.id === detached.id ? "dead" : "unknown")[0]?.status, "error");

  const cancellableRunner = new LocalAgentSessionRunner(config, {
    assertProviderAvailable: () => {},
    runProvider: async (provider, input) => {
      await new Promise<void>((resolvePromise) => {
        input.abortController?.signal.addEventListener("abort", () => resolvePromise(), { once: true });
      });
      throw new Error("provider aborted");
    },
  });
  let cancellableRun: ScheduledLocalAgentRun | undefined;
  const cancellable = await cancellableRunner.start({
    workspaceRoot,
    target: "reviewer",
    prompt: "wait",
  }, {
    kind: "in_process",
    schedule(run) { cancellableRun = run; },
  });
  const executing = cancellableRunner.execute({
    agentId: cancellableRun!.agentId,
    runId: cancellableRun!.runId,
    prompt: cancellableRun!.prompt,
    schedulerKind: "in_process",
    schedulerHandle: "boot-cancel",
  });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  const cancelled = cancellableRunner.cancel(cancellable.id);
  assert.equal(cancelled.status, "stopped");
  assert.equal((await executing).status, "stopped");

  let structuredRun: ScheduledLocalAgentRun | undefined;
  const structuredRunner = new LocalAgentSessionRunner(config, {
    assertProviderAvailable: () => {},
    runProvider: async (provider) => ({
      provider,
      providerSessionId: "structured-session",
      finalResponse: "{\"ignored\":true}",
      structured: { accepted: true },
      items: [],
    }),
  });
  await structuredRunner.start({
    workspaceRoot,
    target: cancellable.id,
    prompt: "continue with schema",
    schema: { type: "object" },
  }, {
    kind: "in_process",
    schedule(run) { structuredRun = run; },
  });
  const structuredResult = await structuredRunner.execute({
    agentId: structuredRun!.agentId,
    runId: structuredRun!.runId,
    prompt: structuredRun!.prompt,
    schema: structuredRun!.schema,
    schedulerKind: "in_process",
    schedulerHandle: "boot-structured",
  });
  assert.equal(structuredResult.latestResponse, '{"accepted":true}');
} finally {
  await rm(root, { recursive: true, force: true });
}
