import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerConfig } from "./config.js";
import {
  getSpeakingBrief,
  recordSpeakingSession,
  registerSpeakingTools,
  runSpeakingCli,
  type SpeakingCliInput,
} from "./speaking-tools.js";
import type { WorkspaceRegistry } from "./workspaces.js";

const root = await mkdtemp(join(tmpdir(), "devspace-speaking-tools-"));
const cliPath = join(
  root,
  "data/hermes/scripts/life/learning/learning_product_cli.py",
);
const projectPath = join(
  root,
  "data/hermes/learning/projects/english-speaking",
);
await mkdir(join(root, "data/hermes/scripts/life/learning"), {
  recursive: true,
});
await mkdir(projectPath, { recursive: true });
await writeFile(
  cliPath,
  [
    "import json",
    "import sys",
    "if 'speaking-brief' in sys.argv:",
    "    print(json.dumps({'schema_version': 'speaking-brief/v2'}))",
    "else:",
    "    report = json.load(sys.stdin)",
    "    print(json.dumps({'imported': True, 'session_id': report['session_id']}))",
    "",
  ].join("\n"),
  "utf8",
);
const realRoot = await realpath(root);
const realCliPath = await realpath(cliPath);
const realProjectPath = await realpath(projectPath);

const workspace = {
  id: "ws-speaking",
  root,
  mode: "checkout" as const,
};
const workspaces = {
  getWorkspace(workspaceId: string) {
    assert.equal(workspaceId, workspace.id);
    return workspace;
  },
} as unknown as WorkspaceRegistry;

try {
  const calls: SpeakingCliInput[] = [];
  const fakeRunner = async (input: SpeakingCliInput) => {
    calls.push(input);
    return input.command === "brief"
      ? { schema_version: "speaking-brief/v2", coach_prompt: "Coach me." }
      : input.report?.session_id === "s-retry"
        ? {
            imported: false,
            status: "already_recorded",
            already_recorded: true,
            safe_to_close: true,
            session_id: "s-test",
          }
        : { imported: true, session_id: input.report?.session_id };
  };

  const brief = await getSpeakingBrief(
    workspaces,
    workspace.id,
    fakeRunner,
  );
  assert.equal(brief.schema_version, "speaking-brief/v2");
  assert.equal(calls[0]?.command, "brief");
  assert.equal(calls[0]?.workspaceRoot, realRoot);
  assert.equal(calls[0]?.cliPath, realCliPath);
  assert.equal(calls[0]?.projectPath, realProjectPath);

  const report = {
    schema_version: "speaking-session/v2",
    session_id: "s-test",
  };
  const receipt = await recordSpeakingSession(
    workspaces,
    workspace.id,
    report,
    fakeRunner,
  );
  assert.equal(receipt.imported, true);
  assert.equal(calls[1]?.command, "record");
  assert.deepEqual(calls[1]?.report, report);

  const legacyReceipt = await recordSpeakingSession(
    workspaces,
    workspace.id,
    { schema_version: "speaking-session/v1", session_id: "s-legacy" },
    fakeRunner,
  );
  assert.equal(legacyReceipt.imported, true);

  const retryReceipt = await recordSpeakingSession(
    workspaces,
    workspace.id,
    { schema_version: "speaking-session/v2", session_id: "s-retry" },
    fakeRunner,
  );
  assert.equal(retryReceipt.status, "already_recorded");
  assert.equal(retryReceipt.safe_to_close, true);

  const mcpServer = new McpServer({
    name: "speaking-tools-test",
    version: "1.0.0",
  });
  registerSpeakingTools(mcpServer, {
    config: {
      logging: {
        level: "silent",
        format: "json",
        requests: false,
        assets: false,
        toolCalls: false,
        shellCommands: false,
        trustProxy: false,
      },
    } as ServerConfig,
    workspaces,
    runCli: fakeRunner,
  });
  const mcpClient = new Client({
    name: "speaking-tools-test",
    version: "1.0.0",
  });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  try {
    const toolNames = (await mcpClient.listTools()).tools.map(
      (tool) => tool.name,
    );
    assert.deepEqual(toolNames.sort(), [
      "get_speaking_brief",
      "record_speaking_session",
    ]);

    const mcpBrief = await mcpClient.callTool({
      name: "get_speaking_brief",
      arguments: { workspaceId: workspace.id },
    });
    assert.equal(
      (
        mcpBrief.structuredContent as {
          data: { schema_version: string };
        }
      ).data.schema_version,
      "speaking-brief/v2",
    );

    const mcpReceipt = await mcpClient.callTool({
      name: "record_speaking_session",
      arguments: { workspaceId: workspace.id, report },
    });
    assert.equal(
      (
        mcpReceipt.structuredContent as {
          data: { session_id: string };
        }
      ).data.session_id,
      "s-test",
    );

    const mcpRetryReceipt = await mcpClient.callTool({
      name: "record_speaking_session",
      arguments: {
        workspaceId: workspace.id,
        report: {
          schema_version: "speaking-session/v2",
          session_id: "s-retry",
        },
      },
    });
    assert.deepEqual(
      (
        mcpRetryReceipt.structuredContent as {
          data: {
            status: string;
            already_recorded: boolean;
            safe_to_close: boolean;
          };
        }
      ).data,
      {
        imported: false,
        status: "already_recorded",
        already_recorded: true,
        safe_to_close: true,
        session_id: "s-test",
      },
    );
  } finally {
    await mcpClient.close();
    await mcpServer.close();
  }

  await assert.rejects(
    () =>
      recordSpeakingSession(
        workspaces,
        workspace.id,
        { schema_version: "wrong" },
        fakeRunner,
      ),
    /speaking-session\/v2 or speaking-session\/v1/,
  );
  assert.equal(calls.length, 7);

  const realBrief = await runSpeakingCli({
    command: "brief",
    workspaceRoot: root,
    cliPath,
    projectPath,
  });
  assert.equal(realBrief.schema_version, "speaking-brief/v2");

  const realReceipt = await runSpeakingCli({
    command: "record",
    workspaceRoot: root,
    cliPath,
    projectPath,
    report,
  });
  assert.equal(realReceipt.imported, true);
  assert.equal(realReceipt.session_id, "s-test");

  const worktreeRegistry = {
    getWorkspace() {
      return { ...workspace, mode: "worktree" as const };
    },
  } as unknown as WorkspaceRegistry;
  await assert.rejects(
    () => getSpeakingBrief(worktreeRegistry, workspace.id, fakeRunner),
    /checkout workspace/,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
