import assert from "node:assert/strict";
import {
  evaluateClientAccess,
  extractDeclaredClient,
  extractJsonRpcId,
  type ClientAccessConfig,
} from "./client-access.js";

const policy: ClientAccessConfig = { mode: "enforce", deniedClients: ["codex"] };
const declared = extractDeclaredClient({
  jsonrpc: "2.0",
  id: 7,
  method: "initialize",
  params: {
    clientInfo: {
      name: "codex-mcp-client",
      title: "Codex",
      version: "0.145.0",
    },
  },
});

assert.deepEqual(declared, {
  name: "codex-mcp-client",
  title: "Codex",
  version: "0.145.0",
  identities: ["codex-mcp-client", "codex"],
});
assert.deepEqual(evaluateClientAccess(policy, declared), {
  allowed: false,
  reason: "denied_client",
  matchedClient: "codex",
});
assert.deepEqual(evaluateClientAccess(policy, undefined), {
  allowed: true,
  reason: "allowed",
});
assert.deepEqual(evaluateClientAccess({ mode: "off", deniedClients: ["codex"] }, declared), {
  allowed: true,
  reason: "disabled",
});
assert.equal(extractJsonRpcId({ id: 7 }), 7);
assert.equal(extractJsonRpcId({ id: true }), null);
assert.equal(extractDeclaredClient({ method: "tools/list", params: {} }), undefined);
