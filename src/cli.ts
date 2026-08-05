#!/usr/bin/env node
import { createRequire } from "node:module";
import { stdin as input, stdout as output } from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as prompts from "@clack/prompts";
import { getShellConfig } from "@earendil-works/pi-coding-agent";
import { satisfies } from "semver";
import { loadConfig } from "./config.js";
import { checkEndpoint, formatEndpointHealth } from "./health.js";
import {
  formatLocalAgentProviderAvailabilitySummary,
  getLocalAgentProviderAvailabilitySnapshot,
} from "./local-agent-availability.js";
import { SqliteOAuthStore } from "./oauth-store.js";
import {
  parseLocalAgentRunArgs,
} from "./local-agent-targets.js";
import { createLocalAgentStore, type LocalAgentRecord } from "./local-agent-store.js";
import { LocalAgentSessionRunner, type ScheduledLocalAgentRun } from "./local-agent-session-runner.js";
import {
  ensureDevspaceDefaultSkills,
  generateOwnerToken,
  loadDevspaceFiles,
  resolveSubagentsFlag,
  writeDevspaceAuth,
  writeDevspaceConfig,
  type DevspaceUserConfig,
} from "./user-config.js";
import { expandHomePath } from "./roots.js";
import { shutdownHttpServer } from "./server-shutdown.js";

type Command = "serve" | "init" | "doctor" | "config" | "agents" | "help" | "version";
const require = createRequire(import.meta.url);
const SUPPORTED_NODE_RANGE = ">=20.12 <27";

async function main(argv: string[]): Promise<void> {
  assertSupportedNode();

  const [rawCommand, ...args] = argv;
  const command = normalizeCommand(rawCommand);

  switch (command) {
    case "serve":
      await ensureConfigured();
      await serve();
      return;
    case "init":
      await runInit({ force: args.includes("--force") });
      return;
    case "doctor":
      await runDoctor();
      return;
    case "config":
      runConfigCommand(args);
      return;
    case "agents":
      await runAgentsCommand(args);
      return;
    case "help":
      printHelp();
      return;
    case "version":
      printVersion();
      return;
  }
}

function normalizeCommand(command: string | undefined): Command {
  if (!command || command === "serve" || command === "start") return "serve";
  if (command === "init" || command === "doctor" || command === "config" || command === "agents") return command;
  if (command === "help" || command === "--help" || command === "-h") return "help";
  if (command === "version" || command === "--version" || command === "-v") return "version";
  throw new Error(`Unknown command: ${command}`);
}

async function ensureConfigured(): Promise<void> {
  const files = loadDevspaceFiles();
  if (files.configExists && files.authExists) return;
  if (process.env.DEVSPACE_OAUTH_OWNER_TOKEN) return;

  if (!input.isTTY || !output.isTTY) {
    throw new Error(
      [
        "DevSpace is not configured and this terminal is non-interactive.",
        "",
        "Run:",
        "  devspace init",
        "",
        "Or provide DEVSPACE_OAUTH_OWNER_TOKEN and DEVSPACE_ALLOWED_ROOTS.",
      ].join("\n"),
    );
  }

  await runInit({ force: false });
}

async function runInit({ force }: { force: boolean }): Promise<void> {
  const files = loadDevspaceFiles();
  if (!force && files.configExists && files.authExists) {
    prompts.log.info(`DevSpace is already configured at ${files.dir}`);
    prompts.log.info("Run `devspace init --force` to update it.");
    return;
  }

  try {
    prompts.intro("DevSpace setup");

    const defaultRoots = files.config.allowedRoots?.join(", ") || process.cwd();
    const rootsAnswer = await textPrompt({
      message: `Where are your projects located? Press Enter to use ${defaultRoots}`,
      placeholder: defaultRoots,
      defaultValue: defaultRoots,
      validate: (value) => value?.trim() ? undefined : "Enter at least one project root.",
    });
    const allowedRoots = rootsAnswer
      .split(",")
      .map((root) => resolve(expandHomePath(root.trim())))
      .filter(Boolean);

    const defaultPort = String(files.config.port ?? 7676);
    const portAnswer = await textPrompt({
      message: `Which local port should DevSpace use? Press Enter to use ${defaultPort}`,
      placeholder: defaultPort,
      defaultValue: defaultPort,
      validate: validatePort,
    });
    const port = Number(portAnswer);

    prompts.note(
      [
        "DevSpace needs a public base URL so ChatGPT or Claude can reach this MCP server.",
        "Create a tunnel or reverse proxy with Cloudflare Tunnel, ngrok, Pinggy, Tailscale Funnel, or your own HTTPS proxy.",
        "Paste the public origin here, without /mcp.",
        "",
        "Example: https://your-tunnel-host.example.com",
      ].join("\n"),
      "Public URL required",
    );
    const publicBaseUrl = normalizePublicBaseUrl(await textPrompt({
      message: files.config.publicBaseUrl
        ? `What is the public base URL? Press Enter to keep ${files.config.publicBaseUrl}`
        : "What is the public base URL?",
      placeholder: files.config.publicBaseUrl ?? "https://your-tunnel-host.example.com",
      defaultValue: files.config.publicBaseUrl ?? "",
      validate: validateRequiredPublicBaseUrl,
    }));

    const config: DevspaceUserConfig = {
      host: files.config.host ?? "127.0.0.1",
      port,
      allowedRoots,
      publicBaseUrl,
      widgets: files.config.widgets ?? "changes",
      inlineOutputCharacters: files.config.inlineOutputCharacters,
      subagents: resolveSubagentsFlag(files.config),
    };
    const auth = {
      ownerToken: files.auth.ownerToken ?? generateOwnerToken(),
    };

    const configPath = writeDevspaceConfig(config);
    const authPath = writeDevspaceAuth(auth);
    const seededSkillPaths = config.subagents ? ensureDevspaceDefaultSkills() : [];

    const lines = [
      `Config: ${configPath}`,
      `Auth: ${authPath}`,
      ...seededSkillPaths.map((path) => `Default skill: ${path}`),
      `Local MCP URL: http://${config.host}:${config.port}/mcp`,
      ...(publicBaseUrl ? [`Public MCP URL: ${publicBaseUrl}/mcp`] : []),
      `UI widgets: ${config.widgets} (owner setting)`,
    ];
    prompts.note(lines.join("\n"), "DevSpace configured");
    prompts.note(
      [
        `Owner password: ${auth.ownerToken}`,
        "Use this when ChatGPT or Claude asks you to approve DevSpace access.",
        `Stored at: ${authPath}`,
      ].join("\n"),
      "Owner password",
    );
    prompts.outro("Run `devspace serve` to start the MCP server.");
  } catch (error) {
    if (error instanceof SetupCancelledError) {
      prompts.cancel("Setup cancelled");
      return;
    }
    throw error;
  }
}

async function serve(): Promise<void> {
  const sqliteStatus = checkSqliteNative();
  if (sqliteStatus !== "ok") {
    throw new Error(
      [
        "better-sqlite3 could not load for this Node runtime.",
        sqliteStatus,
        "",
        "Try reinstalling or rebuilding dependencies under the active Node version:",
        "  npm rebuild better-sqlite3",
      ].join("\n"),
    );
  }

  const { createServer } = await import("./server.js");
  const config = loadConfig();
  const { app, close, localAgentProviders } = createServer(config);
  const httpServer = app.listen(config.port, config.host, () => {
    console.log(`devspace listening on http://${config.host}:${config.port}/mcp`);
    console.log(`public base url: ${config.publicBaseUrl}`);
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`allowed hosts: ${config.allowedHosts.join(", ")}`);
    console.log(`widgets: ${config.widgets}`);
    console.log(`inline output characters: ${config.inlineOutputCharacters}`);
    console.log(
      `managed agent calls: max ${config.workflowAgentCallMax} per Workflow Run, result max ${config.localAgentResultMaxBytes} bytes`,
    );
    console.log(
      `client access: ${config.clientAccess.mode}` +
        (config.clientAccess.deniedClients.length > 0
          ? ` deny=${config.clientAccess.deniedClients.join(",")}`
          : ""),
    );
    if (config.allowedHosts.includes("*")) {
      console.warn("warning: Host header allowlist is disabled because DEVSPACE_ALLOWED_HOSTS=*");
    }
    console.log("auth: Owner password approval required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    if (config.subagents) {
      console.log(`subagent providers: ${formatLocalAgentProviderAvailabilitySummary(localAgentProviders)}`);
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };
  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}

async function runDoctor(): Promise<void> {
  const files = loadDevspaceFiles();
  console.log(`Config dir: ${files.dir}`);
  console.log(`Config file: ${files.configExists ? files.configPath : "missing"}`);
  console.log(`Auth file: ${files.authExists ? files.authPath : "missing"}`);
  console.log(`Node: ${process.version} (${nodeVersionStatus()})`);
  console.log(`Node ABI: ${process.versions.modules}`);
  console.log(`Platform: ${process.platform} ${process.arch}`);
  console.log(`Git: ${checkGitAvailable()}`);
  console.log(`Bash shell: ${checkBashShell()}`);
  console.log(`SQLite native dependency: ${checkSqliteNative()}`);

  try {
    const config = loadConfig();
    const localMcpUrl = `http://${config.host}:${config.port}/mcp`;
    const publicMcp = publicEndpointUrl(config.publicBaseUrl, "mcp");
    const localHealthUrl = `http://${config.host}:${config.port}/healthz`;
    const publicHealthUrl = publicEndpointUrl(config.publicBaseUrl, "healthz");
    console.log(`Local MCP URL: ${localMcpUrl}`);
    console.log(`Public MCP URL: ${publicMcp}`);
    console.log(`Allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log(`Allowed hosts: ${config.allowedHosts.join(", ")}`);
    console.log(`Widgets: ${config.widgets}`);
    console.log(`Inline output characters: ${config.inlineOutputCharacters}`);
    console.log(
      `Managed agent calls: max ${config.workflowAgentCallMax} per Workflow Run, result max ${config.localAgentResultMaxBytes} bytes`,
    );
    console.log(
      `Client access: ${config.clientAccess.mode}` +
        (config.clientAccess.deniedClients.length > 0
          ? ` deny=${config.clientAccess.deniedClients.join(",")}`
          : ""),
    );
    if (config.subagents) {
      console.log(`Subagent providers: ${formatLocalAgentProviderAvailabilitySummary(getLocalAgentProviderAvailabilitySnapshot())}`);
    }

    const [localHealth, publicHealth] = await Promise.all([
      checkEndpoint(localHealthUrl),
      checkEndpoint(publicHealthUrl),
    ]);
    console.log(`Local server: ${formatEndpointHealth(localHealth)}`);
    console.log(`Public tunnel: ${formatEndpointHealth(publicHealth)}`);
    if (!localHealth.ok) {
      console.log("Action: start DevSpace with `devspace serve`.");
    } else if (!publicHealth.ok) {
      console.log("Action: start or repair the HTTPS tunnel, then update publicBaseUrl and reconnect the MCP client.");
    }
  } catch (error) {
    console.log(`Config status: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function runConfigCommand(args: string[]): void {
  const [subcommand, key, ...rest] = args;
  const files = loadDevspaceFiles();

  if (!subcommand || subcommand === "get") {
    console.log(JSON.stringify(files.config, null, 2));
    return;
  }

  if (subcommand === "show") {
    showEffectiveConfig();
    return;
  }

  if (subcommand === "rotate-owner") {
    rotateOwnerPassword();
    return;
  }

  if (subcommand !== "set") {
    throw new Error(`Unknown config command: ${subcommand}`);
  }
  const value = rest.join(" ").trim();
  if (key === "publicBaseUrl") {
    if (!value) throw new Error("Missing publicBaseUrl value.");
    writeDevspaceConfig({
      ...files.config,
      publicBaseUrl: normalizeOptionalPublicBaseUrl(value),
    });
    console.log(`Updated ${files.configPath}`);
    return;
  }

  if (key === "domain") {
    if (!value) throw new Error("Missing domain value.");
    writeDevspaceConfig({
      ...files.config,
      publicBaseUrl: normalizeDomain(value),
    });
    console.log(`Updated ${files.configPath}`);
    console.log("Restart DevSpace and reconnect the MCP App for the domain change to take effect.");
    return;
  }

  if (key === "host") {
    const validation = validateHost(value);
    if (validation) throw new Error(validation);
    writeDevspaceConfig({ ...files.config, host: value });
    console.log(`Updated ${files.configPath}`);
    console.log("Restart DevSpace for the host change to take effect.");
    return;
  }

  if (key === "port") {
    const validation = validatePort(value);
    if (validation) throw new Error(validation);
    writeDevspaceConfig({ ...files.config, port: Number(value) });
    console.log(`Updated ${files.configPath}`);
    console.log("Restart DevSpace and repair the tunnel target if needed.");
    return;
  }

  if (key === "widgets") {
    if (value !== "off" && value !== "changes" && value !== "full") {
      throw new Error("widgets must be one of: off, changes, full.");
    }
    writeDevspaceConfig({ ...files.config, widgets: value });
    console.log(`Updated ${files.configPath}`);
    console.log("Restart DevSpace and reconnect the MCP App for the UI mode change to take effect.");
    return;
  }

  if (key === "autoCommitAccepted") {
    if (value !== "true" && value !== "false") {
      throw new Error("autoCommitAccepted must be true or false.");
    }
    writeDevspaceConfig({ ...files.config, autoCommitAccepted: value === "true" });
    console.log(`Updated ${files.configPath}`);
    console.log("Restart DevSpace and reconnect the MCP App for the commit policy change to take effect.");
    return;
  }

  if (key === "workflowAgentCallMax") {
    const parsed = parseBoundedInteger(value, 1, 256, "workflowAgentCallMax");
    writeDevspaceConfig({ ...files.config, workflowAgentCallMax: parsed });
    console.log(`Updated ${files.configPath}`);
    console.log("Restart DevSpace for the agent-call limit change to take effect.");
    return;
  }

  if (key === "localAgentResultMaxBytes") {
    const parsed = parseBoundedInteger(
      value,
      1,
      16 * 1024 * 1024,
      "localAgentResultMaxBytes",
    );
    writeDevspaceConfig({ ...files.config, localAgentResultMaxBytes: parsed });
    console.log(`Updated ${files.configPath}`);
    console.log("Restart DevSpace for the result-size limit change to take effect.");
    return;
  }

  throw new Error(
    [
      "Supported settings:",
      "  host <hostname-or-ip>",
      "  port <1-65535>",
      "  domain <hostname|url|null>",
      "  publicBaseUrl <url|null>",
      "  widgets <off|changes|full>",
      "  autoCommitAccepted <true|false>",
      "  workflowAgentCallMax <1-256>",
      "  localAgentResultMaxBytes <1-16777216>",
    ].join("\n"),
  );
}

function showEffectiveConfig(): void {
  const files = loadDevspaceFiles();
  const ownerPasswordSource = process.env.DEVSPACE_OAUTH_OWNER_TOKEN
    ? "environment"
    : files.auth.ownerToken
      ? "auth file"
      : "missing";
  try {
    const config = loadConfig();
    console.log(JSON.stringify({
      configDir: files.dir,
      configPath: files.configPath,
      authPath: files.authPath,
      ownerPassword: {
        configured: ownerPasswordSource !== "missing",
        source: ownerPasswordSource,
      },
      effective: {
        host: config.host,
        port: config.port,
        localMcpUrl: `http://${config.host}:${config.port}/mcp`,
        publicBaseUrl: config.publicBaseUrl,
        publicMcpUrl: publicMcpUrl(config.publicBaseUrl),
        stateDir: config.stateDir,
        worktreeRoot: config.worktreeRoot,
        allowedRoots: config.allowedRoots,
        allowedHosts: config.allowedHosts,
        workflowAgentCallMax: config.workflowAgentCallMax,
        localAgentResultMaxBytes: config.localAgentResultMaxBytes,
      },
      persisted: files.config,
      note: "Restart DevSpace after persisted connection or workflow-limit changes.",
    }, null, 2));
  } catch (error) {
    console.log(JSON.stringify({
      configDir: files.dir,
      configPath: files.configPath,
      authPath: files.authPath,
      ownerPassword: {
        configured: ownerPasswordSource !== "missing",
        source: ownerPasswordSource,
      },
      persisted: files.config,
      error: errorMessage(error),
    }, null, 2));
  }
}

function rotateOwnerPassword(): void {
  if (process.env.DEVSPACE_OAUTH_OWNER_TOKEN) {
    throw new Error(
      "DEVSPACE_OAUTH_OWNER_TOKEN is set in the environment. Remove or rotate that environment value instead.",
    );
  }

  const files = loadDevspaceFiles();
  if (!files.authExists) {
    throw new Error("DevSpace auth is not configured. Run `devspace init` first.");
  }
  const config = loadConfig();
  const oauth = new SqliteOAuthStore(config.stateDir);
  let cleared;
  try {
    cleared = oauth.clearAll();
  } finally {
    oauth.close();
  }

  const ownerToken = generateOwnerToken();
  writeDevspaceAuth({ ...files.auth, ownerToken });
  console.log(`Updated ${files.authPath}`);
  console.log(
    `Revoked OAuth grants: ${cleared.clients} client(s), ${cleared.accessTokens} access token(s), ${cleared.refreshTokens} refresh token(s).`,
  );
  console.log(`New owner password: ${ownerToken}`);
  console.log("Restart DevSpace, then reconnect and approve the MCP App with the new password.");
}

function publicMcpUrl(publicBaseUrl: string): string {
  return publicEndpointUrl(publicBaseUrl, "mcp");
}

function publicEndpointUrl(publicBaseUrl: string, endpoint: string): string {
  const base = new URL(publicBaseUrl);
  if (!base.pathname.endsWith("/")) {
    base.pathname = `${base.pathname}/`;
  }
  return new URL(endpoint, base).toString();
}

function printHelp(): void {
  console.log(
    [
      "DevSpace",
      "",
      "Usage:",
      "  devspace                 Run first-time setup if needed, then start the server",
      "  devspace serve           Start the server",
      "  devspace init            Create or update ~/.devspace/config.json and auth.json",
      "  devspace doctor          Show config, runtime, and native dependency status",
      "  devspace config get      Print persisted config",
      "  devspace config show     Show effective connection settings without secrets",
      "  devspace config rotate-owner",
      "  devspace config set host <hostname-or-ip>",
      "  devspace config set port <1-65535>",
      "  devspace config set domain <hostname|url|null>",
      "  devspace config set publicBaseUrl <url|null>",
      "  devspace config set widgets <off|changes|full>",
      "  devspace config set autoCommitAccepted <true|false>",
      "  devspace config set workflowAgentCallMax <1-256>",
      "  devspace config set localAgentResultMaxBytes <1-16777216>",
      "  devspace agents ls       List subagent sessions",
      "  devspace agents run <profile-or-provider-or-id> [--model <model>] [--thinking <level>] [--access <policy>] <prompt>",
      "  devspace agents show <id>",
      "  devspace -v, --version   Print the installed version",
      "",
      "For temporary tunnels:",
      "  DEVSPACE_PUBLIC_BASE_URL=https://example.trycloudflare.com devspace serve",
    ].join("\n"),
  );
}

async function runAgentsCommand(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case "ls":
    case "list":
      await runAgentsList();
      return;
    case "run":
      await runAgentsRun(rest);
      return;
    case "show":
      await runAgentsShow(rest);
      return;
    case "__worker":
      await runAgentsWorker(rest);
      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      printAgentsHelp();
      return;
    default:
      throw new Error(`Unknown agents command: ${subcommand}`);
  }
}

async function runAgentsList(): Promise<void> {
  const config = loadConfig();
  const store = createLocalAgentStore(config);
  const agents = store.list(resolveCurrentWorkspaceScope());

  if (agents.length === 0) {
    console.log("No subagent sessions found for this workspace.");
    return;
  }

  for (const agent of agents) {
    console.log(formatAgentLine(agent));
  }
}

async function runAgentsRun(args: string[]): Promise<void> {
  const parsed = parseLocalAgentRunArgs(args);
  const config = loadConfig();
  const workspaceRoot = resolveCurrentWorkspaceRoot();
  const runner = new LocalAgentSessionRunner(config);
  const record = await runner.start({
    workspaceId: process.env.DEVSPACE_WORKSPACE_ID,
    workspaceRoot,
    target: parsed.target,
    prompt: parsed.prompt,
    model: parsed.model,
    thinking: parsed.thinking,
    executionPolicy: parsed.executionPolicy,
  }, {
    kind: "detached",
    schedule: spawnAgentWorker,
  });
  console.log(formatAgentLine(record));
}

async function runAgentsShow(args: string[]): Promise<void> {
  const [id] = args;
  if (!id) throw new Error("Usage: devspace agents show <id>");

  const config = loadConfig();
  const runner = new LocalAgentSessionRunner(config);
  runner.recoverStaleStarting();
  runner.recoverInterruptedDetached(inspectDetachedWorker);
  const store = createLocalAgentStore(config);
  let record = store.get(id);
  if (!record) throw new Error(`Unknown subagent id: ${id}`);

  const deadline = Date.now() + 15_000;
  while ((record.status === "starting" || record.status === "running") && Date.now() < deadline) {
    await sleep(500);
    record = store.get(id) ?? record;
  }

  console.log(formatAgentLine(record));
  if (record.latestResponse) {
    console.log(record.latestResponse);
    return;
  }
  if (record.error) {
    console.log(record.error);
    return;
  }
  if (record.status === "starting" || record.status === "running") {
    console.log(`No final response yet. Call \`devspace agents show ${record.id}\` again later.`);
  }
}

function inspectDetachedWorker(record: LocalAgentRecord): "alive" | "dead" | "unknown" {
  const pid = Number(record.schedulerHandle);
  if (!Number.isInteger(pid) || pid <= 0 || !record.runId) return "unknown";
  if (process.platform === "win32") return "unknown";
  const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) return "dead";
  const command = result.stdout?.trim() ?? "";
  if (!command) return "dead";
  return command.includes(record.id) && command.includes(record.runId) ? "alive" : "unknown";
}

async function runAgentsWorker(args: string[]): Promise<void> {
  const [id, runIdFlag, runId, promptFileFlag, promptFile] = args;
  if (!id || runIdFlag !== "--run-id" || !runId || promptFileFlag !== "--prompt-file" || !promptFile) {
    throw new Error("Usage: devspace agents __worker <id> --run-id <run-id> --prompt-file <path>");
  }

  const config = loadConfig();
  const runner = new LocalAgentSessionRunner(config);
  try {
    const prompt = await readFile(promptFile, "utf8");
    await runner.execute({
      agentId: id,
      runId,
      prompt,
      schedulerKind: "detached",
      schedulerHandle: String(process.pid),
    });
  } finally {
    rmSync(resolve(promptFile, ".."), { recursive: true, force: true });
  }
}

function spawnAgentWorker(run: ScheduledLocalAgentRun): void {
  const promptFile = writeAgentPromptFile(run.prompt);
  const child = spawn(process.execPath, [
    ...process.execArgv,
    fileURLToPath(import.meta.url),
    "agents",
    "__worker",
    run.agentId,
    "--run-id",
    run.runId,
    "--prompt-file",
    promptFile,
  ], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
}

function writeAgentPromptFile(prompt: string): string {
  const directory = mkdtempSync(join(tmpdir(), "devspace-agent-prompt-"));
  const filePath = join(directory, "prompt.txt");
  writeFileSync(filePath, prompt, { mode: 0o600 });
  return filePath;
}

function resolveCurrentWorkspaceRoot(): string {
  return resolve(process.env.DEVSPACE_WORKSPACE_ROOT || process.cwd());
}

function resolveCurrentWorkspaceScope(): { workspaceId?: string; workspaceRoot: string } {
  return {
    workspaceId: process.env.DEVSPACE_WORKSPACE_ID,
    workspaceRoot: resolveCurrentWorkspaceRoot(),
  };
}

function formatAgentLine(agent: Pick<
  LocalAgentRecord,
  "id" | "status" | "profileName" | "provider" | "model" | "thinking"
>): string {
  const model = agent.model ? ` ${agent.model}` : "";
  const thinking = agent.thinking ? ` thinking=${agent.thinking}` : "";
  return `${agent.id} ${agent.status} ${agent.profileName} ${agent.provider}${model}${thinking}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function printAgentsHelp(): void {
  console.log(
    [
      "DevSpace agents",
      "",
      "Usage:",
      "  devspace agents ls",
      "  devspace agents run <profile-or-provider-or-id> [--model <model>] [--thinking <level>] [--access <policy>] <prompt>",
      "  devspace agents show <id>",
    ].join("\n"),
  );
}

function printVersion(): void {
  const packageJson = require("../package.json") as { version?: unknown };
  if (typeof packageJson.version !== "string") {
    throw new Error("Unable to read DevSpace package version.");
  }

  console.log(packageJson.version);
}

function normalizeOptionalPublicBaseUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "none") return null;

  return normalizePublicBaseUrl(trimmed);
}

function normalizePublicBaseUrl(value: string): string {
  const trimmed = value.trim();
  const parsed = new URL(trimmed);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function normalizeDomain(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "none") return null;
  return normalizePublicBaseUrl(
    trimmed.includes("://") ? trimmed : `https://${trimmed}`,
  );
}

type TextPromptOptions = Omit<Parameters<typeof prompts.text>[0], "validate"> & {
  defaultValue: string;
  validate?: (value: string | undefined) => string | Error | undefined;
};

async function textPrompt(options: TextPromptOptions): Promise<string> {
  const result = await prompts.text({
    ...options,
    validate: (value) => options.validate?.(value?.trim() ? value : options.defaultValue),
  });
  if (prompts.isCancel(result)) throw new SetupCancelledError();
  const value = String(result).trim();
  return value || options.defaultValue;
}

function validatePort(value: string | undefined): string | undefined {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? undefined
    : "Enter a port between 1 and 65535.";
}

function validateHost(value: string | undefined): string | undefined {
  const host = value?.trim() ?? "";
  if (!host) return "Enter a host name or IP address.";
  if (host.includes("://") || /[/?#\s]/.test(host)) {
    return "Host must be a hostname or IP address without a scheme, path, or whitespace.";
  }
  return undefined;
}

function parseBoundedInteger(
  value: string,
  minimum: number,
  maximum: number,
  label: string,
): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

function validateRequiredPublicBaseUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return "Enter the public URL from your tunnel or reverse proxy.";
  if (trimmed.endsWith("/mcp")) return "Enter the base URL only, without /mcp.";
  return validatePublicBaseUrl(trimmed);
}

function validatePublicBaseUrl(value: string): string | undefined {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? undefined
      : "Use an http or https URL.";
  } catch {
    return "Enter a valid URL, for example https://your-tunnel-host.example.com.";
  }
}

function assertSupportedNode(): void {
  if (satisfies(process.versions.node, SUPPORTED_NODE_RANGE)) return;

  throw new Error(
    [
      `DevSpace requires Node ${SUPPORTED_NODE_RANGE}.`,
      `Current Node: ${process.version}`,
      "",
      "Install Node 22 LTS or use a version manager such as nvm, fnm, or mise.",
    ].join("\n"),
  );
}

function nodeVersionStatus(): string {
  return satisfies(process.versions.node, SUPPORTED_NODE_RANGE)
    ? `supported ${SUPPORTED_NODE_RANGE}`
    : `unsupported, requires ${SUPPORTED_NODE_RANGE}`;
}

class SetupCancelledError extends Error {}

function checkSqliteNative(): string {
  try {
    const Database = require("better-sqlite3") as typeof import("better-sqlite3");
    const db = new Database(":memory:");
    db.close();
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function checkGitAvailable(): string {
  try {
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    return execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable (${message})`;
  }
}

function checkBashShell(): string {
  try {
    const { shell, args } = getShellConfig();
    return `${shell} ${args.join(" ")}`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `unavailable (${message})`;
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
