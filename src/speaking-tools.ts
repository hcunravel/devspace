import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { registerAppTool as registerExtAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { ServerConfig } from "./config.js";
import { logEvent } from "./logger.js";
import { isPathInsideRoot } from "./roots.js";
import { TOOL_NAMES } from "./tool-catalog.js";
import type { WorkspaceRegistry } from "./workspaces.js";

const SPEAKING_CLI_RELATIVE_PATH =
  "data/hermes/scripts/life/learning/learning_product_cli.py";
const SPEAKING_PROJECT_RELATIVE_PATH =
  "data/hermes/learning/projects/english-speaking";
const MAX_REPORT_CHARACTERS = 256_000;
const MAX_CLI_OUTPUT_BYTES = 1_000_000;
const CLI_TIMEOUT_MS = 30_000;

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const RECORD_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export type SpeakingCliCommand = "brief" | "record";

export interface SpeakingCliInput {
  command: SpeakingCliCommand;
  workspaceRoot: string;
  cliPath: string;
  projectPath: string;
  report?: Record<string, unknown>;
}

export type SpeakingCliRunner = (
  input: SpeakingCliInput,
) => Promise<Record<string, unknown>>;

export interface SpeakingToolRegistrationOptions {
  config: ServerConfig;
  workspaces: WorkspaceRegistry;
  runCli?: SpeakingCliRunner;
  registerTool?: typeof registerExtAppTool;
}

interface SpeakingPaths {
  workspaceRoot: string;
  cliPath: string;
  projectPath: string;
}

export function registerSpeakingTools(
  server: McpServer,
  {
    config,
    workspaces,
    runCli = runSpeakingCli,
    registerTool = registerExtAppTool,
  }: SpeakingToolRegistrationOptions,
): void {
  registerTool(
    server,
    TOOL_NAMES.application.getSpeakingBrief,
    {
      title: "Load English speaking brief",
      description:
        "Load a compact speaking-brief/v2 from the fixed English speaking project inside an already-open ai-agent checkout. Use it before starting a fresh GPT-Live conversation so the coach receives the learner's latest weaknesses, review targets, and complete session prompt. This tool never writes learning state.",
      inputSchema: {
        workspaceId: z
          .string()
          .min(1)
          .describe("Workspace identifier returned by open_workspace."),
      },
      outputSchema: {
        result: z.string(),
        data: z.record(z.string(), z.unknown()),
      },
      _meta: {},
      annotations: READ_ANNOTATIONS,
    },
    async ({ workspaceId }) => {
      const brief = await getSpeakingBrief(workspaces, workspaceId, runCli);
      logEvent(config.logging, "info", "speaking_tool_call", {
        tool: TOOL_NAMES.application.getSpeakingBrief,
        workspaceId,
        success: true,
      });
      return speakingToolResult(brief);
    },
  );

  registerTool(
    server,
    TOOL_NAMES.application.recordSpeakingSession,
    {
      title: "Record English speaking session",
      description:
        "Validate and import one speaking-session/v2 report, or a compatible v1 report, into the fixed English speaking project inside an already-open ai-agent checkout. An identical retry succeeds with status already_recorded and performs no write; reusing a session ID for different content fails. New state writes create timestamped same-directory backups. No arbitrary path or command is accepted.",
      inputSchema: {
        workspaceId: z
          .string()
          .min(1)
          .describe("Workspace identifier returned by open_workspace."),
        report: z
          .record(z.string(), z.unknown())
          .describe(
            "One complete speaking-session/v2 JSON object generated from the just-finished voice conversation. speaking-session/v1 remains accepted for old reports.",
          ),
      },
      outputSchema: {
        result: z.string(),
        data: z.record(z.string(), z.unknown()),
      },
      _meta: {},
      annotations: RECORD_ANNOTATIONS,
    },
    async ({ workspaceId, report }) => {
      const receipt = await recordSpeakingSession(
        workspaces,
        workspaceId,
        report,
        runCli,
      );
      logEvent(config.logging, "info", "speaking_tool_call", {
        tool: TOOL_NAMES.application.recordSpeakingSession,
        workspaceId,
        sessionId:
          typeof report.session_id === "string" ? report.session_id : undefined,
        status:
          typeof receipt.status === "string" ? receipt.status : undefined,
        success: true,
      });
      return speakingToolResult(receipt);
    },
  );
}

export async function getSpeakingBrief(
  workspaces: WorkspaceRegistry,
  workspaceId: string,
  runCli: SpeakingCliRunner = runSpeakingCli,
): Promise<Record<string, unknown>> {
  const paths = await resolveSpeakingPaths(workspaces, workspaceId);
  return runCli({ command: "brief", ...paths });
}

export async function recordSpeakingSession(
  workspaces: WorkspaceRegistry,
  workspaceId: string,
  report: Record<string, unknown>,
  runCli: SpeakingCliRunner = runSpeakingCli,
): Promise<Record<string, unknown>> {
  if (
    report.schema_version !== "speaking-session/v1"
    && report.schema_version !== "speaking-session/v2"
  ) {
    throw new Error(
      "record_speaking_session requires schema_version speaking-session/v2 or speaking-session/v1",
    );
  }
  const serialized = JSON.stringify(report);
  if (serialized.length > MAX_REPORT_CHARACTERS) {
    throw new Error(
      `speaking report exceeds ${MAX_REPORT_CHARACTERS} characters`,
    );
  }
  const paths = await resolveSpeakingPaths(workspaces, workspaceId);
  return runCli({ command: "record", report, ...paths });
}

export async function runSpeakingCli(
  input: SpeakingCliInput,
): Promise<Record<string, unknown>> {
  const args = [
    input.cliPath,
    input.command === "brief" ? "speaking-brief" : "speaking-import",
    "--project",
    input.projectPath,
    "--scheduler",
    "legacy",
  ];
  const stdin =
    input.command === "record"
      ? `${JSON.stringify(input.report)}\n`
      : "";
  if (input.command === "record") {
    args.push("--report", "-");
  }

  const output = await runBoundedProcess("python3", args, {
    cwd: input.workspaceRoot,
    stdin,
    timeoutMs: CLI_TIMEOUT_MS,
    maxOutputBytes: MAX_CLI_OUTPUT_BYTES,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("English speaking CLI returned invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("English speaking CLI must return one JSON object");
  }
  return parsed as Record<string, unknown>;
}

async function resolveSpeakingPaths(
  workspaces: WorkspaceRegistry,
  workspaceId: string,
): Promise<SpeakingPaths> {
  const workspace = workspaces.getWorkspace(workspaceId);
  if (workspace.mode !== "checkout") {
    throw new Error(
      "English speaking state is available only from the ai-agent checkout workspace",
    );
  }
  const workspaceRoot = await realpath(workspace.root);
  const cliPath = await realpath(
    join(workspaceRoot, SPEAKING_CLI_RELATIVE_PATH),
  );
  const projectPath = await realpath(
    join(workspaceRoot, SPEAKING_PROJECT_RELATIVE_PATH),
  );
  if (
    !isPathInsideRoot(cliPath, workspaceRoot)
    || !isPathInsideRoot(projectPath, workspaceRoot)
  ) {
    throw new Error("English speaking paths must remain inside the workspace");
  }
  const [cliInfo, projectInfo] = await Promise.all([
    stat(cliPath),
    stat(projectPath),
  ]);
  if (!cliInfo.isFile()) {
    throw new Error("English speaking CLI path is not a file");
  }
  if (!projectInfo.isDirectory()) {
    throw new Error("English speaking project path is not a directory");
  }
  return { workspaceRoot, cliPath, projectPath };
}

function speakingToolResult(data: Record<string, unknown>) {
  const result = JSON.stringify(data, null, 2);
  return {
    content: [{ type: "text" as const, text: result }],
    structuredContent: { result, data },
  };
}

async function runBoundedProcess(
  executable: string,
  args: string[],
  {
    cwd,
    stdin,
    timeoutMs,
    maxOutputBytes,
  }: {
    cwd: string;
    stdin: string;
    timeoutMs: number;
    maxOutputBytes: number;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PYTHONUTF8: "1" },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      callback();
    };
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        child.kill("SIGKILL");
        finish(() => reject(new Error("English speaking CLI output limit exceeded")));
        return;
      }
      target.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => finish(() => reject(error)));
    child.stdin.on("error", (error) => finish(() => reject(error)));
    child.on("close", (code, signal) => {
      finish(() => {
        const stdoutText = Buffer.concat(stdout).toString("utf8");
        const stderrText = Buffer.concat(stderr).toString("utf8");
        if (code !== 0) {
          const detail = (stderrText || stdoutText || `signal ${signal ?? "unknown"}`)
            .replaceAll(cwd, "<workspace>")
            .slice(-2_000)
            .trim();
          reject(new Error(`English speaking CLI failed: ${detail}`));
          return;
        }
        resolve(stdoutText);
      });
    });
    timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new Error("English speaking CLI timed out")));
    }, timeoutMs);
    timeout.unref();
    child.stdin.end(stdin);
  });
}
