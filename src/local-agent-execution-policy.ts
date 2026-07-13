import type { LocalAgentProvider } from "./local-agent-profiles.js";

export type LocalAgentExecutionPolicy = "read_only" | "workspace_write" | "full_access";

const SUPPORTED_POLICIES: Record<LocalAgentProvider, readonly LocalAgentExecutionPolicy[]> = {
  codex: ["read_only", "workspace_write", "full_access"],
  claude: ["read_only", "full_access"],
  opencode: ["full_access"],
  pi: ["full_access"],
  cursor: ["full_access"],
  copilot: ["full_access"],
};

export class UnsupportedExecutionPolicyError extends Error {
  constructor(
    readonly provider: LocalAgentProvider,
    readonly policy: LocalAgentExecutionPolicy,
  ) {
    super(
      `${provider} cannot enforce execution policy '${policy}'. Supported policies: ${SUPPORTED_POLICIES[provider].join(", ")}.`,
    );
    this.name = "UnsupportedExecutionPolicyError";
  }
}

export function supportedExecutionPolicies(
  provider: LocalAgentProvider,
): readonly LocalAgentExecutionPolicy[] {
  return SUPPORTED_POLICIES[provider];
}

export function supportsExecutionPolicy(
  provider: LocalAgentProvider,
  policy: LocalAgentExecutionPolicy,
): boolean {
  return SUPPORTED_POLICIES[provider].includes(policy);
}

export function assertExecutionPolicySupported(
  provider: LocalAgentProvider,
  policy: LocalAgentExecutionPolicy,
): void {
  if (!supportsExecutionPolicy(provider, policy)) {
    throw new UnsupportedExecutionPolicyError(provider, policy);
  }
}

export function readExecutionPolicy(
  value: unknown,
  fallback: LocalAgentExecutionPolicy = "read_only",
): LocalAgentExecutionPolicy {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === "read_only" || value === "workspace_write" || value === "full_access") return value;
  throw new Error(`Execution policy must be read_only, workspace_write, or full_access; received: ${String(value)}`);
}
