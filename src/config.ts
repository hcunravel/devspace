import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandHomePath } from "./roots.js";
import type { ClientAccessConfig, ClientAccessMode } from "./client-access.js";
import type { LoggingConfig, LogFormat, LogLevel } from "./logger.js";
import type { OAuthConfig } from "./oauth-provider.js";
import { DEFAULT_INLINE_OUTPUT_CHARACTERS } from "./tool-output.js";
import { devspaceAgentsDir, devspaceSkillsDir, loadDevspaceFiles } from "./user-config.js";

export type ToolMode = "minimal" | "full" | "codex";
export type WidgetMode = "off" | "changes" | "full";
export type WorkflowToolMode = "compact" | "advanced";
const DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_ARTIFACT_MAX_FILE_BYTES = 100 * 1024 * 1024;
const DEFAULT_LOCAL_AGENT_RESULT_MAX_BYTES = 1024 * 1024;

export interface ServerConfig {
  host: string;
  port: number;
  oauth: OAuthConfig;
  allowedRoots: string[];
  allowedHosts: string[];
  publicBaseUrl: string;
  toolMode: ToolMode;
  workflowToolMode: WorkflowToolMode;
  widgets: WidgetMode;
  inlineOutputCharacters: number;
  stateDir: string;
  worktreeRoot: string;
  artifactsEnabled: boolean;
  artifactMaxFileBytes: number;
  skillsEnabled: boolean;
  skillPaths: string[];
  devspaceSkillsDir: string;
  devspaceAgentsDir: string;
  subagents: boolean;
  autoCommitAccepted: boolean;
  agentDir: string;
  readOnlyLab: boolean;
  mcpSessionIdleTimeoutMs: number;
  mcpSessionCleanupIntervalMs: number;
  mcpSessionHandshakeTimeoutMs: number;
  mcpSessionMax: number;
  localAgentRetentionDays: number;
  localAgentMaxRecords: number;
  workflowAgentCallMax: number;
  localAgentResultMaxBytes: number;
  clientAccess: ClientAccessConfig;
  logging: LoggingConfig;
}

function parsePort(value: string | number | undefined): number {
  if (value === undefined || value === "") return 7676;

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${value}`);
  }

  return port;
}

function parseAllowedRoots(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) {
    const roots = value.map((entry) => entry.trim()).filter(Boolean);
    return (roots.length > 0 ? roots : [process.cwd()]).map((root) => resolve(expandHomePath(root)));
  }

  const rawRoots =
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];

  const roots = rawRoots.length > 0 ? rawRoots : [process.cwd()];
  return roots.map((root) => resolve(expandHomePath(root)));
}

function parseAllowedHosts(value: string | string[] | undefined, derivedHosts: string[]): string[] {
  if (Array.isArray(value)) {
    return normalizeAllowedHosts(value, derivedHosts);
  }

  const rawHosts =
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? [];

  return normalizeAllowedHosts(rawHosts, derivedHosts);
}

function normalizeAllowedHosts(rawHosts: string[], derivedHosts: string[]): string[] {
  const hosts = rawHosts.length > 0 ? rawHosts : derivedHosts;
  if (hosts.includes("*")) return ["*"];
  return Array.from(new Set(hosts.map((host) => host.trim()).filter(Boolean)));
}

function parseBoolean(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes(value?.toLowerCase() ?? "");
}

function parseToolMode(env: NodeJS.ProcessEnv): ToolMode {
  const mode = env.DEVSPACE_TOOL_MODE;
  if (mode === "minimal" || mode === "full" || mode === "codex") return mode;
  if (mode) throw new Error(`Invalid DEVSPACE_TOOL_MODE: ${mode}`);

  if (env.DEVSPACE_MINIMAL_TOOLS !== undefined) {
    return parseBoolean(env.DEVSPACE_MINIMAL_TOOLS) ? "minimal" : "full";
  }
  return "minimal";
}

function parseWorkflowToolMode(value: string | undefined): WorkflowToolMode {
  if (!value || value === "compact") return "compact";
  if (value === "advanced") return "advanced";
  throw new Error(`Invalid DEVSPACE_WORKFLOW_TOOLS: ${value}`);
}

function parseLogLevel(value: string | undefined): LogLevel {
  if (!value || value === "info") return "info";
  if (["silent", "error", "warn", "debug"].includes(value)) return value as LogLevel;

  throw new Error(`Invalid DEVSPACE_LOG_LEVEL: ${value}`);
}

function parseLogFormat(value: string | undefined): LogFormat {
  if (!value || value === "json") return "json";
  if (value === "pretty") return "pretty";

  throw new Error(`Invalid DEVSPACE_LOG_FORMAT: ${value}`);
}

function parsePathList(value: string | undefined): string[] {
  return (
    value
      ?.split(",")
      .map((entry) => entry.trim())
      .filter(Boolean) ?? []
  );
}

function parseStringList(value: string | undefined, fallback: string[]): string[] {
  const entries = value
    ?.split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return entries && entries.length > 0 ? entries : fallback;
}

function parseClientAccessMode(value: string | undefined): ClientAccessMode {
  if (value === undefined || value === "off") return "off";
  if (value === "enforce") return value;
  throw new Error(`Invalid DEVSPACE_CLIENT_ACCESS_MODE: ${value}`);
}

function parseClientAccessConfig(
  env: NodeJS.ProcessEnv,
  fileConfig: { mode?: ClientAccessMode; deniedClients?: string[] } | undefined,
): ClientAccessConfig {
  return {
    mode: parseClientAccessMode(env.DEVSPACE_CLIENT_ACCESS_MODE ?? fileConfig?.mode),
    deniedClients: env.DEVSPACE_DENIED_CLIENTS !== undefined
      ? parseStringList(env.DEVSPACE_DENIED_CLIENTS, [])
      : [...(fileConfig?.deniedClients ?? [])],
  };
}

function parsePositiveInteger(
  value: string | number | undefined,
  fallback: number,
  name: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (value === undefined || value === "") return fallback;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`Invalid ${name}: ${value}`);
  }

  return parsed;
}

function parseLoggingConfig(env: NodeJS.ProcessEnv): LoggingConfig {
  return {
    level: parseLogLevel(env.DEVSPACE_LOG_LEVEL),
    format: parseLogFormat(env.DEVSPACE_LOG_FORMAT),
    requests: env.DEVSPACE_LOG_REQUESTS === undefined ? true : parseBoolean(env.DEVSPACE_LOG_REQUESTS),
    assets: parseBoolean(env.DEVSPACE_LOG_ASSETS),
    toolCalls: env.DEVSPACE_LOG_TOOL_CALLS === undefined ? true : parseBoolean(env.DEVSPACE_LOG_TOOL_CALLS),
    shellCommands: parseBoolean(env.DEVSPACE_LOG_SHELL_COMMANDS),
    trustProxy: parseBoolean(env.DEVSPACE_TRUST_PROXY),
  };
}

function parseWidgetMode(value: string | undefined): WidgetMode {
  if (!value || value === "changes") return "changes";
  if (value === "off" || value === "full") return value;

  throw new Error(`Invalid DEVSPACE_WIDGETS: ${value}`);
}

function parseRequiredSecret(value: string | undefined, name: string): string {
  const secret = value?.trim();
  if (!secret) {
    throw new Error(`${name} is required for DevSpace OAuth. Run: devspace init`);
  }
  if (secret.length < 16) {
    throw new Error(`${name} must be at least 16 characters long.`);
  }
  return secret;
}

function parseOAuthConfig(env: NodeJS.ProcessEnv, ownerToken: string | undefined): OAuthConfig {
  return {
    ownerToken: parseRequiredSecret(env.DEVSPACE_OAUTH_OWNER_TOKEN ?? ownerToken, "DEVSPACE_OAUTH_OWNER_TOKEN"),
    accessTokenTtlSeconds: parsePositiveInteger(
      env.DEVSPACE_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      DEFAULT_OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      "DEVSPACE_OAUTH_ACCESS_TOKEN_TTL_SECONDS",
    ),
    refreshTokenTtlSeconds: parsePositiveInteger(
      env.DEVSPACE_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
      DEFAULT_OAUTH_REFRESH_TOKEN_TTL_SECONDS,
      "DEVSPACE_OAUTH_REFRESH_TOKEN_TTL_SECONDS",
    ),
    scopes: parseStringList(env.DEVSPACE_OAUTH_SCOPES, ["devspace"]),
    allowedRedirectHosts: parseStringList(env.DEVSPACE_OAUTH_ALLOWED_REDIRECT_HOSTS, [
      "chatgpt.com",
      "localhost",
      "127.0.0.1",
    ]),
  };
}

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  if (env.DEVSPACE_CONFIG_DIR) {
    return join(resolve(expandHomePath(env.DEVSPACE_CONFIG_DIR)), "state");
  }
  return join(homedir(), ".local", "share", "devspace");
}

function defaultWorktreeRoot(): string {
  return join(homedir(), ".devspace", "worktrees");
}

function defaultAgentDir(): string {
  return join(homedir(), ".codex");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const files = loadDevspaceFiles(env);
  const host = env.HOST ?? files.config.host ?? "127.0.0.1";
  const port = parsePort(env.PORT ?? files.config.port);
  const publicBaseUrl = parsePublicBaseUrl(
    env.DEVSPACE_PUBLIC_BASE_URL ?? files.config.publicBaseUrl ?? localPublicBaseUrl(host, port),
  );
  const derivedAllowedHosts = [
    "localhost",
    "127.0.0.1",
    "::1",
    host,
    new URL(publicBaseUrl).hostname,
    ...(files.config.allowedHosts ?? []),
  ];

  return {
    host,
    port,
    oauth: parseOAuthConfig(env, files.auth.ownerToken),
    allowedRoots: parseAllowedRoots(env.DEVSPACE_ALLOWED_ROOTS ?? files.config.allowedRoots),
    allowedHosts: parseAllowedHosts(env.DEVSPACE_ALLOWED_HOSTS, derivedAllowedHosts),
    publicBaseUrl,
    toolMode: parseToolMode(env),
    workflowToolMode: parseWorkflowToolMode(env.DEVSPACE_WORKFLOW_TOOLS),
    widgets: parseWidgetMode(env.DEVSPACE_WIDGETS ?? files.config.widgets),
    inlineOutputCharacters: parsePositiveInteger(
      env.DEVSPACE_INLINE_OUTPUT_CHARACTERS ?? files.config.inlineOutputCharacters,
      DEFAULT_INLINE_OUTPUT_CHARACTERS,
      "DEVSPACE_INLINE_OUTPUT_CHARACTERS",
    ),
    stateDir: resolve(expandHomePath(env.DEVSPACE_STATE_DIR ?? files.config.stateDir ?? defaultStateDir(env))),
    worktreeRoot: resolve(expandHomePath(env.DEVSPACE_WORKTREE_ROOT ?? files.config.worktreeRoot ?? defaultWorktreeRoot())),
    artifactsEnabled:
      env.DEVSPACE_ARTIFACTS === undefined
        ? files.config.artifactsEnabled === true
        : parseBoolean(env.DEVSPACE_ARTIFACTS),
    artifactMaxFileBytes: parsePositiveInteger(
      env.DEVSPACE_ARTIFACT_MAX_FILE_BYTES ?? numberConfigValue(files.config.artifactMaxFileBytes),
      DEFAULT_ARTIFACT_MAX_FILE_BYTES,
      "DEVSPACE_ARTIFACT_MAX_FILE_BYTES",
    ),
    skillsEnabled: env.DEVSPACE_SKILLS === undefined ? true : parseBoolean(env.DEVSPACE_SKILLS),
    skillPaths: parsePathList(env.DEVSPACE_SKILL_PATHS),
    devspaceSkillsDir: devspaceSkillsDir(env),
    devspaceAgentsDir: devspaceAgentsDir(env),
    subagents:
      env.DEVSPACE_SUBAGENTS === undefined
        ? files.config.subagents === true
        : parseBoolean(env.DEVSPACE_SUBAGENTS),
    autoCommitAccepted:
      env.DEVSPACE_AUTO_COMMIT_ACCEPTED === undefined
        ? files.config.autoCommitAccepted === true
        : parseBoolean(env.DEVSPACE_AUTO_COMMIT_ACCEPTED),
    agentDir: resolve(expandHomePath(env.DEVSPACE_AGENT_DIR ?? files.config.agentDir ?? defaultAgentDir())),
    readOnlyLab: parseBoolean(env.DEVSPACE_READ_ONLY_LAB),
    mcpSessionIdleTimeoutMs: parsePositiveInteger(
      env.DEVSPACE_MCP_SESSION_IDLE_TIMEOUT_MS,
      24 * 60 * 60 * 1_000,
      "DEVSPACE_MCP_SESSION_IDLE_TIMEOUT_MS",
    ),
    mcpSessionCleanupIntervalMs: parsePositiveInteger(
      env.DEVSPACE_MCP_SESSION_CLEANUP_INTERVAL_MS,
      5 * 60 * 1_000,
      "DEVSPACE_MCP_SESSION_CLEANUP_INTERVAL_MS",
    ),
    mcpSessionHandshakeTimeoutMs: parsePositiveInteger(
      env.DEVSPACE_MCP_SESSION_HANDSHAKE_TIMEOUT_MS,
      30 * 1_000,
      "DEVSPACE_MCP_SESSION_HANDSHAKE_TIMEOUT_MS",
    ),
    mcpSessionMax: parsePositiveInteger(env.DEVSPACE_MCP_SESSION_MAX, 128, "DEVSPACE_MCP_SESSION_MAX"),
    localAgentRetentionDays: parsePositiveInteger(
      env.DEVSPACE_AGENT_RETENTION_DAYS,
      30,
      "DEVSPACE_AGENT_RETENTION_DAYS",
    ),
    localAgentMaxRecords: parsePositiveInteger(
      env.DEVSPACE_AGENT_MAX_RECORDS,
      500,
      "DEVSPACE_AGENT_MAX_RECORDS",
    ),
    workflowAgentCallMax: parsePositiveInteger(
      env.DEVSPACE_WORKFLOW_AGENT_CALL_MAX
        ?? numberConfigValue(files.config.workflowAgentCallMax),
      8,
      "DEVSPACE_WORKFLOW_AGENT_CALL_MAX",
      256,
    ),
    localAgentResultMaxBytes: parsePositiveInteger(
      env.DEVSPACE_AGENT_RESULT_MAX_BYTES
        ?? numberConfigValue(files.config.localAgentResultMaxBytes),
      DEFAULT_LOCAL_AGENT_RESULT_MAX_BYTES,
      "DEVSPACE_AGENT_RESULT_MAX_BYTES",
      16 * 1024 * 1024,
    ),
    clientAccess: parseClientAccessConfig(env, files.config.clientAccess),
    logging: parseLoggingConfig(env),
  };
}

function numberConfigValue(value: number | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

function parsePublicBaseUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function localPublicBaseUrl(host: string, port: number): string {
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const formattedHost = publicHost.includes(":") && !publicHost.startsWith("[")
    ? `[${publicHost}]`
    : publicHost;
  return `http://${formattedHost}:${port}`;
}
