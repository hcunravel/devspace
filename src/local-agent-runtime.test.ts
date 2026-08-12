import assert from "node:assert/strict";
import type { RunResult, ThreadOptions } from "@openai/codex-sdk";
import {
  CodexSdkLocalAgentRuntime,
  createCodexSdkLocalAgentRuntime,
} from "./local-agent-runtime.js";

const emptyTurn = (finalResponse: string): RunResult => ({
  finalResponse,
  items: [],
  usage: null,
});

class FakeThread {
  prompts: string[] = [];
  turnOptions: Array<{ outputSchema?: unknown; signal?: AbortSignal } | undefined> = [];

  constructor(readonly id: string | null) {}

  async run(
    prompt: string,
    options?: { outputSchema?: unknown; signal?: AbortSignal },
  ): Promise<RunResult> {
    this.prompts.push(prompt);
    this.turnOptions.push(options);
    if (options?.outputSchema) return emptyTurn('{"ok":true}');
    return emptyTurn(`response:${prompt}`);
  }
}

class FakeCodex {
  started: ThreadOptions[] = [];
  resumed: Array<{ id: string; options?: ThreadOptions }> = [];
  readonly startThreadInstance = new FakeThread("new-thread");
  readonly resumeThreadInstance = new FakeThread("resumed-thread");

  startThread(options?: ThreadOptions): FakeThread {
    this.started.push(options ?? {});
    return this.startThreadInstance;
  }

  resumeThread(id: string, options?: ThreadOptions): FakeThread {
    this.resumed.push({ id, options });
    return this.resumeThreadInstance;
  }
}

const codex = new FakeCodex();
const runtime = new CodexSdkLocalAgentRuntime(codex);
const readOnly = await runtime.run({
  prompt: "inspect only",
  workspace: "/tmp/project",
  executionPolicy: "read_only",
});

assert.equal(readOnly.provider, "codex");
assert.equal(readOnly.providerSessionId, "new-thread");
assert.equal(readOnly.finalResponse, "response:inspect only");
assert.equal(readOnly.structured, undefined);
assert.deepEqual(codex.startThreadInstance.prompts, ["inspect only"]);
assert.deepEqual(codex.startThreadInstance.turnOptions, [undefined]);
assert.deepEqual(codex.started[0], {
  workingDirectory: "/tmp/project",
  sandboxMode: "read-only",
  approvalPolicy: "never",
  model: undefined,
  modelReasoningEffort: undefined,
});

await runtime.run({
  prompt: "make change",
  workspace: "/tmp/project",
  executionPolicy: "workspace_write",
  model: "gpt-5.4",
  thinking: "high",
});

assert.deepEqual(codex.started[1], {
  workingDirectory: "/tmp/project",
  sandboxMode: "workspace-write",
  approvalPolicy: "never",
  model: "gpt-5.4",
  modelReasoningEffort: "high",
});

const usageRuntime = new CodexSdkLocalAgentRuntime({
  startThread: () => ({
    id: "usage-thread",
    async run(): Promise<RunResult> {
      return {
        finalResponse: "usage response",
        items: [],
        usage: {
          input_tokens: 120,
          cached_input_tokens: 40,
          output_tokens: 30,
          reasoning_output_tokens: 10,
        },
      };
    },
  }),
  resumeThread: () => { throw new Error("unreachable"); },
});
const withUsage = await usageRuntime.run({
  prompt: "measure usage",
  workspace: "/tmp/project",
  executionPolicy: "read_only",
});
assert.deepEqual(withUsage.usage, {
  inputTokens: 120,
  cachedInputTokens: 40,
  outputTokens: 30,
  reasoningOutputTokens: 10,
  totalTokens: 150,
});

const schema = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
} as const;
const abortController = new AbortController();
const structured = await runtime.run({
  prompt: "return structured",
  workspace: "/tmp/project",
  executionPolicy: "read_only",
  schema,
  abortController,
});
assert.deepEqual(structured.structured, { ok: true });
assert.deepEqual(codex.startThreadInstance.turnOptions.at(-1), {
  outputSchema: schema,
  signal: abortController.signal,
});

const resumed = await runtime.run({
  prompt: "continue",
  workspace: "/tmp/project",
  providerSessionId: "existing-thread",
  executionPolicy: "full_access",
});

assert.equal(resumed.providerSessionId, "resumed-thread");
assert.deepEqual(codex.resumeThreadInstance.prompts, ["continue"]);
assert.deepEqual(codex.resumeThreadInstance.turnOptions, [undefined]);
assert.deepEqual(codex.resumed, [
  {
    id: "existing-thread",
    options: {
      workingDirectory: "/tmp/project",
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      model: undefined,
      modelReasoningEffort: undefined,
    },
  },
]);

const created = await createCodexSdkLocalAgentRuntime(undefined, () => new FakeCodex());
assert.equal(created.provider, "codex");
