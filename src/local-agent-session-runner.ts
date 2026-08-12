import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ServerConfig } from "./config.js";
import { runLocalAgentProvider } from "./local-agent-adapters.js";
import { assertLocalAgentProviderAvailable } from "./local-agent-availability.js";
import { assertExecutionPolicySupported, type LocalAgentExecutionPolicy } from "./local-agent-execution-policy.js";
import {
  isLocalAgentProvider,
  loadLocalAgentProfiles,
  type LocalAgentProfile,
  type LocalAgentProvider,
} from "./local-agent-profiles.js";
import {
  LocalAgentStore,
  type LocalAgentRecord,
  type LocalAgentSchedulerKind,
} from "./local-agent-store.js";
import { resolveLocalAgentTarget } from "./local-agent-targets.js";
import type { LocalAgentRunInput, LocalAgentRunResult } from "./local-agent-runtime.js";
import {
  classifyWorkflowError,
  WorkflowError,
  type StructuredWorkflowError,
} from "./workflow-errors.js";
import { WorkflowRunStore } from "./workflow-run-store.js";

export interface ScheduledLocalAgentRun {
  agentId: string;
  runId: string;
  prompt: string;
  schema?: object;
}

export interface LocalAgentScheduler {
  readonly kind: LocalAgentSchedulerKind;
  schedule(run: ScheduledLocalAgentRun): Promise<void> | void;
}

export interface StartLocalAgentSessionInput {
  workspaceId?: string;
  workspaceRoot: string;
  target: string;
  prompt: string;
  model?: string;
  requestedModel?: string;
  thinking?: string;
  executionPolicy?: LocalAgentExecutionPolicy;
  parentAgentId?: string;
  purpose?: LocalAgentRecord["purpose"];
  workflowRunId?: string;
  schema?: object;
}

interface LocalAgentSessionRunnerDependencies {
  loadProfiles?: typeof loadLocalAgentProfiles;
  runProvider?: (
    provider: LocalAgentProvider,
    input: LocalAgentRunInput,
  ) => Promise<LocalAgentRunResult>;
  assertProviderAvailable?: (provider: LocalAgentProvider) => void;
}

export class LocalAgentSessionRunner {
  private readonly loadProfiles: typeof loadLocalAgentProfiles;
  private readonly runProvider: NonNullable<LocalAgentSessionRunnerDependencies["runProvider"]>;
  private readonly assertProviderAvailable: NonNullable<LocalAgentSessionRunnerDependencies["assertProviderAvailable"]>;
  private readonly activeRuns = new Map<string, AbortController>();

  constructor(
    private readonly config: ServerConfig,
    dependencies: LocalAgentSessionRunnerDependencies = {},
  ) {
    this.loadProfiles = dependencies.loadProfiles ?? loadLocalAgentProfiles;
    this.runProvider = dependencies.runProvider ?? runLocalAgentProvider;
    this.assertProviderAvailable = dependencies.assertProviderAvailable ?? assertLocalAgentProviderAvailable;
  }

  async start(
    input: StartLocalAgentSessionInput,
    scheduler: LocalAgentScheduler,
  ): Promise<LocalAgentRecord> {
    const prepared = await this.prepare(input);
    try {
      await scheduler.schedule({
        agentId: prepared.id,
        runId: prepared.runId!,
        prompt: input.prompt,
        schema: input.schema,
      });
      return prepared;
    } catch (error) {
      const message = errorMessage(error);
      const classified = new WorkflowError({
        code: "PROCESS_INTERRUPTED",
        message: `Scheduler failed: ${message}`,
        retryable: true,
        recoveryAction: "RETRY",
      }, error instanceof Error ? { cause: error } : undefined);
      const store = new LocalAgentStore(this.config.stateDir);
      try {
        store.failRun(prepared.id, prepared.runId!, classified.message);
      } finally {
        store.close();
      }
      this.failWorkflowAgentCall(prepared.runId!, classified.toJSON());
      throw classified;
    }
  }

  async execute(input: {
    agentId: string;
    runId: string;
    prompt: string;
    schema?: object;
    schedulerKind: LocalAgentSchedulerKind;
    schedulerHandle: string;
    throwOnFailure?: boolean;
  }): Promise<LocalAgentRecord> {
    const store = new LocalAgentStore(this.config.stateDir);
    let record: LocalAgentRecord;
    try {
      record = store.claimRun(
        input.agentId,
        input.runId,
        input.schedulerKind,
        input.schedulerHandle,
      );
    } catch (error) {
      const classified = classifyWorkflowError(error);
      this.failWorkflowAgentCall(input.runId, classified.toJSON());
      throw classified;
    } finally {
      store.close();
    }
    try {
      this.markWorkflowAgentCallRunning(input.runId, record.id);
    } catch (error) {
      const classified = classifyWorkflowError(error);
      const failureStore = new LocalAgentStore(this.config.stateDir);
      try {
        failureStore.failRun(
          record.id,
          input.runId,
          `[${classified.code}] ${classified.message}`,
        );
      } finally {
        failureStore.close();
      }
      this.failWorkflowAgentCall(input.runId, classified.toJSON());
      throw classified;
    }

    const controller = new AbortController();
    const activeKey = runKey(record.id, input.runId);
    this.activeRuns.set(activeKey, controller);
    try {
      const profiles = await this.loadProfiles(this.config, record.workspaceRoot);
      const profile = profiles.find((candidate) => candidate.name === record.profileName);
      const prompt = profile
        ? applyProfilePrompt(profile, input.prompt)
        : rawProviderPrompt(record, input.prompt);
      const provider = readProvider(record.provider);
      const result = await this.runProvider(provider, {
        prompt,
        workspace: record.workspaceRoot,
        providerSessionId: record.providerSessionId,
        executionPolicy: record.executionPolicy,
        model: record.model ?? profile?.model,
        thinking: record.thinking ?? profile?.thinking,
        schema: input.schema,
        abortController: controller,
      });
      const latestResponse = result.structured === undefined
        ? result.finalResponse
        : JSON.stringify(result.structured);
      const resultBytes = Buffer.byteLength(latestResponse, "utf8");
      if (resultBytes > this.config.localAgentResultMaxBytes) {
        throw new WorkflowError({
          code: "RESULT_TOO_LARGE",
          message: `Agent result is ${resultBytes} bytes, exceeding the ${this.config.localAgentResultMaxBytes}-byte limit.`,
          retryable: false,
          recoveryAction: "SPLIT_TASK",
          details: {
            agentId: record.id,
            runId: input.runId,
            resultBytes,
            maximum: this.config.localAgentResultMaxBytes,
          },
        });
      }
      const completionStore = new LocalAgentStore(this.config.stateDir);
      let completed: LocalAgentRecord;
      try {
        completed = completionStore.completeRun(record.id, input.runId, {
          providerSessionId: result.providerSessionId ?? undefined,
          latestResponse,
          observedProvider: result.provider,
          observedModel: result.observedModel,
          usage: result.usage,
        });
      } finally {
        completionStore.close();
      }
      this.completeWorkflowAgentCall(input.runId, resultBytes);
      return completed;
    } catch (error) {
      const classified = classifyAgentExecutionError(error, record.provider);
      const failureStore = new LocalAgentStore(this.config.stateDir);
      try {
        const current = failureStore.get(record.id);
        if (current?.status === "stopped") {
          this.cancelWorkflowAgentCall(input.runId, current.error ?? "Cancelled by user.");
          return current;
        }
        const failed = current?.status === "starting" || current?.status === "running"
          ? failureStore.failRun(
              record.id,
              input.runId,
              `[${classified.code}] ${classified.message}`,
            )
          : current ?? record;
        this.failWorkflowAgentCall(input.runId, classified.toJSON());
        if (input.throwOnFailure || current?.status === "idle") throw classified;
        return failed;
      } finally {
        failureStore.close();
      }
    } finally {
      this.activeRuns.delete(activeKey);
    }
  }

  cancel(idOrPrefix: string): LocalAgentRecord {
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      const record = store.get(idOrPrefix);
      if (!record) throw new Error(`Unknown subagent id: ${idOrPrefix}`);
      if (record.status !== "starting" && record.status !== "running") return record;

      if (record.runId) {
        this.activeRuns.get(runKey(record.id, record.runId))?.abort(
          new Error("Subagent run cancelled by user."),
        );
      }
      if (record.schedulerKind === "detached") {
        const pid = Number(record.schedulerHandle);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // The detached worker may already have exited.
          }
        }
      }
      const stopped = store.stopRun(record.id, record.runId, "Cancelled by user.");
      if (record.runId) this.cancelWorkflowAgentCall(record.runId, "Cancelled by user.");
      return stopped;
    } finally {
      store.close();
    }
  }

  recoverInterruptedInProcess(currentBootId: string): LocalAgentRecord[] {
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      const recovered = store.recoverInterruptedInProcess(currentBootId);
      this.recordRecoveredFailures(recovered);
      return recovered;
    } finally {
      store.close();
    }
  }

  recoverStaleStarting(graceMs = 60_000): LocalAgentRecord[] {
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      const recovered = store.recoverStaleStarting(new Date(Date.now() - graceMs));
      this.recordRecoveredFailures(recovered);
      return recovered;
    } finally {
      store.close();
    }
  }

  recoverInterruptedDetached(
    inspect: (record: LocalAgentRecord) => "alive" | "dead" | "unknown",
  ): LocalAgentRecord[] {
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      const recovered = store.listActive()
        .filter((record) => record.status === "running" && record.schedulerKind === "detached")
        .filter((record) => inspect(record) === "dead")
        .map((record) => store.failRun(record.id, record.runId!, "Detached worker exited before the run completed."));
      this.recordRecoveredFailures(recovered);
      return recovered;
    } finally {
      store.close();
    }
  }

  private async prepare(input: StartLocalAgentSessionInput): Promise<LocalAgentRecord> {
    const workspaceRoot = resolve(input.workspaceRoot);
    const store = new LocalAgentStore(this.config.stateDir);
    const localRunId = randomUUID();
    let workflowCallStarted = false;
    try {
      const existing = store.get(input.target);
      if (existing) {
        if (resolve(existing.workspaceRoot) !== workspaceRoot) {
          throw new Error(`Subagent ${existing.id} belongs to a different workspace.`);
        }
        const provider = readProvider(existing.provider);
        const executionPolicy = input.executionPolicy ?? existing.executionPolicy;
        const model = input.model ?? existing.model;
        const thinking = input.thinking ?? existing.thinking;
        this.startWorkflowAgentCall(input, {
          localRunId,
          localAgentId: existing.id,
          purpose: input.purpose ?? existing.purpose ?? "exploration",
          provider,
          profileName: existing.profileName,
          model,
          thinking,
        });
        workflowCallStarted = Boolean(input.workflowRunId);
        try {
          this.assertAvailable(provider);
          assertExecutionPolicySupported(provider, executionPolicy);
          return store.beginRun(existing.id, {
            runId: localRunId,
            model,
            requestedModel: input.requestedModel ?? input.model,
            thinking,
            executionPolicy,
          });
        } catch (error) {
          if (workflowCallStarted) {
            this.failWorkflowAgentCall(localRunId, classifyWorkflowError(error).toJSON());
          }
          throw error;
        }
      }

      const profiles = await this.loadProfiles(this.config, workspaceRoot);
      const target = resolveLocalAgentTarget(input.target, profiles, input.model, input.thinking);
      if (!target) throw new Error(`Unknown subagent profile or provider: ${input.target}`);
      const executionPolicy = input.executionPolicy ?? target.executionPolicy;
      this.startWorkflowAgentCall(input, {
        localRunId,
        purpose: input.purpose ?? "exploration",
        provider: target.provider,
        profileName: target.name,
        model: target.model,
        thinking: target.thinking,
      });
      workflowCallStarted = Boolean(input.workflowRunId);
      let createdRecord: LocalAgentRecord | undefined;
      try {
        this.assertAvailable(target.provider);
        assertExecutionPolicySupported(target.provider, executionPolicy);
        createdRecord = store.create({
          workspaceId: input.workspaceId,
          workspaceRoot,
          profileName: target.name,
          provider: target.provider,
          model: target.model,
          requestedModel: input.requestedModel ?? input.model,
          thinking: target.thinking,
          executionPolicy,
          parentAgentId: input.parentAgentId,
          purpose: input.purpose,
          runId: localRunId,
        });
        if (workflowCallStarted) {
          this.bindWorkflowAgentCall(localRunId, createdRecord.id);
        }
        return createdRecord;
      } catch (error) {
        if (createdRecord) {
          const current = store.get(createdRecord.id);
          if (current?.status === "starting") {
            store.failRun(
              createdRecord.id,
              localRunId,
              `[${classifyWorkflowError(error).code}] ${errorMessage(error)}`,
            );
          }
        }
        if (workflowCallStarted) {
          this.failWorkflowAgentCall(localRunId, classifyWorkflowError(error).toJSON());
        }
        throw error;
      }
    } finally {
      store.close();
    }
  }

  private assertAvailable(provider: LocalAgentProvider): void {
    try {
      this.assertProviderAvailable(provider);
    } catch (error) {
      throw new WorkflowError({
        code: "PROVIDER_UNAVAILABLE",
        message: `${provider} provider is unavailable: ${errorMessage(error)}`,
        retryable: false,
        recoveryAction: "MANUAL_REVIEW",
        details: { provider },
      }, { cause: error });
    }
  }

  private startWorkflowAgentCall(
    input: StartLocalAgentSessionInput,
    call: {
      localRunId: string;
      localAgentId?: string;
      purpose: NonNullable<LocalAgentRecord["purpose"]>;
      provider: string;
      profileName: string;
      model?: string;
      thinking?: string;
    },
  ): void {
    if (!input.workflowRunId) return;
    const runs = new WorkflowRunStore(this.config.stateDir);
    try {
      runs.startAgentCall({
        workflowRunId: input.workflowRunId,
        localRunId: call.localRunId,
        localAgentId: call.localAgentId,
        purpose: call.purpose,
        provider: call.provider,
        profileName: call.profileName,
        model: call.model,
        thinking: call.thinking,
        maxCalls: this.config.workflowAgentCallMax,
      });
    } finally {
      runs.close();
    }
  }

  private bindWorkflowAgentCall(localRunId: string, localAgentId: string): void {
    const runs = new WorkflowRunStore(this.config.stateDir);
    try {
      runs.bindAgentCall(localRunId, localAgentId);
    } finally {
      runs.close();
    }
  }

  private markWorkflowAgentCallRunning(localRunId: string, localAgentId: string): void {
    const runs = new WorkflowRunStore(this.config.stateDir);
    try {
      if (runs.getAgentCallByLocalRunId(localRunId)) {
        runs.markAgentCallRunning(localRunId, localAgentId);
      }
    } finally {
      runs.close();
    }
  }

  private completeWorkflowAgentCall(localRunId: string, resultBytes: number): void {
    const runs = new WorkflowRunStore(this.config.stateDir);
    try {
      if (runs.getAgentCallByLocalRunId(localRunId)) {
        runs.completeAgentCall(localRunId, {
          resultBytes,
          maxResultBytes: this.config.localAgentResultMaxBytes,
        });
      }
    } finally {
      runs.close();
    }
  }

  private failWorkflowAgentCall(
    localRunId: string,
    error: StructuredWorkflowError,
  ): void {
    const runs = new WorkflowRunStore(this.config.stateDir);
    try {
      runs.failAgentCall(localRunId, error);
    } finally {
      runs.close();
    }
  }

  private cancelWorkflowAgentCall(localRunId: string, message: string): void {
    const runs = new WorkflowRunStore(this.config.stateDir);
    try {
      runs.cancelAgentCall(localRunId, message);
    } finally {
      runs.close();
    }
  }

  private recordRecoveredFailures(records: LocalAgentRecord[]): void {
    for (const record of records) {
      if (!record.runId) continue;
      this.failWorkflowAgentCall(record.runId, {
        code: "PROCESS_INTERRUPTED",
        message: record.error ?? "Agent process was interrupted.",
        retryable: true,
        recoveryAction: "RETRY",
      });
    }
  }
}

function applyProfilePrompt(profile: LocalAgentProfile, prompt: string): string {
  const body = profile.body.trim();
  return body ? `${body}\n\nTask:\n${prompt}` : prompt;
}

function rawProviderPrompt(record: LocalAgentRecord, prompt: string): string {
  if (record.profileName !== record.provider || !isLocalAgentProvider(record.provider)) {
    throw new Error(`Subagent profile not found: ${record.profileName}`);
  }
  return prompt;
}

function readProvider(value: string): LocalAgentProvider {
  if (!isLocalAgentProvider(value)) throw new Error(`Unknown subagent provider: ${value}`);
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyAgentExecutionError(
  error: unknown,
  provider: string,
): WorkflowError {
  const classified = classifyWorkflowError(error);
  if (classified.code !== "UNKNOWN") return classified;
  return new WorkflowError({
    code: "PROVIDER_EXECUTION_FAILED",
    message: `${provider} agent execution failed: ${classified.message}`,
    retryable: false,
    recoveryAction: "MANUAL_REVIEW",
    details: { provider },
  }, error instanceof Error ? { cause: error } : undefined);
}

function runKey(agentId: string, runId: string): string {
  return `${agentId}:${runId}`;
}
