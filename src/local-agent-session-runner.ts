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
  thinking?: string;
  executionPolicy?: LocalAgentExecutionPolicy;
  parentAgentId?: string;
  purpose?: LocalAgentRecord["purpose"];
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
      const store = new LocalAgentStore(this.config.stateDir);
      try {
        store.failRun(prepared.id, prepared.runId!, `Scheduler failed: ${message}`);
      } finally {
        store.close();
      }
      throw new Error(`Scheduler failed: ${message}`, { cause: error });
    }
  }

  async execute(input: {
    agentId: string;
    runId: string;
    prompt: string;
    schema?: object;
    schedulerKind: LocalAgentSchedulerKind;
    schedulerHandle: string;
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
    } finally {
      store.close();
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
      const completionStore = new LocalAgentStore(this.config.stateDir);
      try {
        return completionStore.completeRun(record.id, input.runId, {
          providerSessionId: result.providerSessionId ?? undefined,
          latestResponse: result.structured === undefined
            ? result.finalResponse
            : JSON.stringify(result.structured),
        });
      } finally {
        completionStore.close();
      }
    } catch (error) {
      const failureStore = new LocalAgentStore(this.config.stateDir);
      try {
        const current = failureStore.get(record.id);
        if (current?.status === "stopped") return current;
        return failureStore.failRun(record.id, input.runId, errorMessage(error));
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
      return store.stopRun(record.id, record.runId, "Cancelled by user.");
    } finally {
      store.close();
    }
  }

  recoverInterruptedInProcess(currentBootId: string): LocalAgentRecord[] {
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      return store.recoverInterruptedInProcess(currentBootId);
    } finally {
      store.close();
    }
  }

  recoverStaleStarting(graceMs = 60_000): LocalAgentRecord[] {
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      return store.recoverStaleStarting(new Date(Date.now() - graceMs));
    } finally {
      store.close();
    }
  }

  recoverInterruptedDetached(
    inspect: (record: LocalAgentRecord) => "alive" | "dead" | "unknown",
  ): LocalAgentRecord[] {
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      return store.listActive()
        .filter((record) => record.status === "running" && record.schedulerKind === "detached")
        .filter((record) => inspect(record) === "dead")
        .map((record) => store.failRun(record.id, record.runId!, "Detached worker exited before the run completed."));
    } finally {
      store.close();
    }
  }

  private async prepare(input: StartLocalAgentSessionInput): Promise<LocalAgentRecord> {
    const workspaceRoot = resolve(input.workspaceRoot);
    const store = new LocalAgentStore(this.config.stateDir);
    try {
      const existing = store.get(input.target);
      if (existing) {
        if (resolve(existing.workspaceRoot) !== workspaceRoot) {
          throw new Error(`Subagent ${existing.id} belongs to a different workspace.`);
        }
        const provider = readProvider(existing.provider);
        const executionPolicy = input.executionPolicy ?? existing.executionPolicy;
        this.assertProviderAvailable(provider);
        assertExecutionPolicySupported(provider, executionPolicy);
        return store.beginRun(existing.id, {
          runId: randomUUID(),
          model: input.model ?? existing.model,
          thinking: input.thinking ?? existing.thinking,
          executionPolicy,
        });
      }

      const profiles = await this.loadProfiles(this.config, workspaceRoot);
      const target = resolveLocalAgentTarget(input.target, profiles, input.model, input.thinking);
      if (!target) throw new Error(`Unknown subagent profile or provider: ${input.target}`);
      const executionPolicy = input.executionPolicy ?? target.executionPolicy;
      this.assertProviderAvailable(target.provider);
      assertExecutionPolicySupported(target.provider, executionPolicy);
      return store.create({
        workspaceId: input.workspaceId,
        workspaceRoot,
        profileName: target.name,
        provider: target.provider,
        model: target.model,
        thinking: target.thinking,
        executionPolicy,
        parentAgentId: input.parentAgentId,
        purpose: input.purpose,
        runId: randomUUID(),
      });
    } finally {
      store.close();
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

function runKey(agentId: string, runId: string): string {
  return `${agentId}:${runId}`;
}
