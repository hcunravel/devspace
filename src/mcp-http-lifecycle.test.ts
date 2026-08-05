import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "./config.js";
import { SqliteOAuthStore } from "./oauth-store.js";
import { createServer } from "./server.js";
import { shutdownHttpServer } from "./server-shutdown.js";

const root = await mkdtemp(join(tmpdir(), "devspace-mcp-http-lifecycle-"));

try {
  const stateDir = join(root, "state");
  const config = {
    ...loadConfig({
      DEVSPACE_ALLOWED_ROOTS: root,
      DEVSPACE_CONFIG_DIR: join(root, "config"),
      DEVSPACE_HOST: "127.0.0.1",
      DEVSPACE_LOG_LEVEL: "silent",
      DEVSPACE_MCP_SESSION_MAX: "1",
      DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
      DEVSPACE_PUBLIC_BASE_URL: "http://127.0.0.1:7676",
      DEVSPACE_STATE_DIR: stateDir,
      DEVSPACE_SUBAGENTS: "0",
    }),
    port: 0,
    publicBaseUrl: "http://127.0.0.1:0",
  };
  const resource = "http://127.0.0.1:0/mcp";
  const accessToken = "mcp-http-lifecycle-access-token";

  const oauth = new SqliteOAuthStore(stateDir);
  const clientRegistration = oauth.registerClient({
    redirect_uris: ["http://127.0.0.1/callback"],
  }, ["127.0.0.1"]);
  oauth.saveAccessToken(hashToken(accessToken), {
    clientId: clientRegistration.client_id,
    scopes: ["devspace"],
    expiresAt: Math.floor(Date.now() / 1000) + 60,
    resource,
  });
  oauth.close();

  const running = createServer(config);
  const httpServer = running.app.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    for (let index = 0; index < 3; index += 1) {
      const transport = new StreamableHTTPClientTransport(
        new URL(`${baseUrl}/mcp`),
        {
          requestInit: {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
        },
      );
      const client = new Client(
        { name: `devspace-lifecycle-test-${index}`, version: "1.0.0" },
        { capabilities: {} },
      );

      await client.connect(transport);
      assert.ok(transport.sessionId);
      const tools = await client.listTools();
      assert.ok(tools.tools.length > 0);

      const connectedHealth = await readHealth(baseUrl);
      assert.equal(connectedHealth.mcpSessions.sessions, 1);
      assert.equal(connectedHealth.mcpSessions.initializing, 0);
      assert.equal(connectedHealth.mcpSessions.pendingReservations, 0);
      assert.equal(connectedHealth.mcpSessions.occupiedCapacity, 1);

      await transport.terminateSession();
      await client.close();
      await waitForNoSessions(baseUrl);
    }
  } finally {
    await shutdownHttpServer(httpServer, running.close);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

interface HealthPayload {
  mcpSessions: {
    sessions: number;
    initializing: number;
    pendingReservations: number;
    occupiedCapacity: number;
  };
}

async function readHealth(baseUrl: string): Promise<HealthPayload> {
  const response = await fetch(`${baseUrl}/healthz`);
  assert.equal(response.status, 200);
  return await response.json() as HealthPayload;
}

async function waitForNoSessions(baseUrl: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const health = await readHealth(baseUrl);
    if (health.mcpSessions.sessions === 0) {
      assert.equal(health.mcpSessions.pendingReservations, 0);
      assert.equal(health.mcpSessions.occupiedCapacity, 0);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("MCP session did not close before the lifecycle-test deadline.");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}
