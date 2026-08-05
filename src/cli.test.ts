import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteOAuthStore } from "./oauth-store.js";

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};

for (const flag of ["-v", "--version"]) {
  const output = execFileSync("node", ["--import", "tsx", "src/cli.ts", flag], {
    encoding: "utf8",
    env: { ...process.env, DEVSPACE_CONFIG_DIR: "/tmp/devspace-cli-version-test" },
  }).trim();

  assert.equal(output, packageJson.version);
}

const root = mkdtempSync(join(tmpdir(), "devspace-cli-config-test-"));
try {
  const configDir = join(root, "config");
  const stateDir = join(configDir, "state");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({
    host: "127.0.0.1",
    port: 7676,
    allowedRoots: [root],
    publicBaseUrl: "https://old.example.test",
    stateDir,
  }, null, 2));
  const oldOwnerToken = "old-owner-password-that-is-long-enough";
  writeFileSync(join(configDir, "auth.json"), JSON.stringify({
    ownerToken: oldOwnerToken,
  }, null, 2));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DEVSPACE_CONFIG_DIR: configDir,
  };
  delete env.DEVSPACE_OAUTH_OWNER_TOKEN;

  runCli(["config", "set", "host", "0.0.0.0"], env);
  runCli(["config", "set", "port", "8443"], env);
  runCli(["config", "set", "domain", "devspace.example.test"], env);
  runCli(["config", "set", "workflowAgentCallMax", "12"], env);
  runCli(["config", "set", "localAgentResultMaxBytes", "4096"], env);

  const showBeforeRotation = runCli(["config", "show"], env);
  assert.match(showBeforeRotation, /"host": "0\.0\.0\.0"/);
  assert.match(showBeforeRotation, /"port": 8443/);
  assert.match(showBeforeRotation, /https:\/\/devspace\.example\.test\/mcp/);
  assert.match(showBeforeRotation, /"workflowAgentCallMax": 12/);
  assert.doesNotMatch(showBeforeRotation, new RegExp(oldOwnerToken));

  const oauth = new SqliteOAuthStore(stateDir);
  const client = oauth.registerClient({
    redirect_uris: ["https://chatgpt.com/connector/oauth/callback"],
  }, ["chatgpt.com"]);
  oauth.saveAccessToken("access-hash", {
    clientId: client.client_id,
    scopes: ["devspace"],
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  });
  oauth.saveRefreshToken("refresh-hash", {
    clientId: client.client_id,
    scopes: ["devspace"],
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  });
  oauth.close();

  const rotation = runCli(["config", "rotate-owner"], env);
  assert.match(rotation, /Revoked OAuth grants: 1 client\(s\), 1 access token\(s\), 1 refresh token\(s\)/);
  assert.match(rotation, /New owner password:/);
  assert.doesNotMatch(rotation, new RegExp(oldOwnerToken));

  const auth = JSON.parse(
    readFileSync(join(configDir, "auth.json"), "utf8"),
  ) as { ownerToken: string };
  assert.notEqual(auth.ownerToken, oldOwnerToken);
  assert.ok(auth.ownerToken.length >= 32);

  const verifyOAuth = new SqliteOAuthStore(stateDir);
  assert.equal(verifyOAuth.getClient(client.client_id), undefined);
  assert.equal(verifyOAuth.getAccessToken("access-hash"), undefined);
  assert.equal(verifyOAuth.getRefreshToken("refresh-hash"), undefined);
  verifyOAuth.close();

  const showAfterRotation = runCli(["config", "show"], env);
  assert.doesNotMatch(showAfterRotation, new RegExp(auth.ownerToken));
  assert.match(showAfterRotation, /"source": "auth file"/);
} finally {
  rmSync(root, { recursive: true, force: true });
}

function runCli(args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(
    "node",
    ["--import", "tsx", "src/cli.ts", ...args],
    {
      encoding: "utf8",
      env,
    },
  ).trim();
}
