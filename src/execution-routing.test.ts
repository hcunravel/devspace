import assert from "node:assert/strict";
import { decideImplementationRoute, requestsDevspaceFirst } from "./execution-routing.js";

assert.equal(requestsDevspaceFirst("这个任务完全交由 DevSpace 去完成"), true);
assert.equal(requestsDevspaceFirst("任务完全交由devsapce去完成"), true);
assert.equal(requestsDevspaceFirst("Use a DevSpace-first implementation"), true);
assert.equal(requestsDevspaceFirst("让 Codex 完成这个任务"), false);

assert.deepEqual(
  decideImplementationRoute({
    request: "这个任务完全交由 DevSpace 去完成",
    intent: "implement",
    directToolsEnabled: true,
    readOnlyLab: false,
  }),
  {
    route: "adaptive",
    devspaceFirstRequested: true,
    reason: "The user requested DevSpace ownership; direct tools are available and Codex remains an authorized fallback.",
  },
);

assert.equal(
  decideImplementationRoute({
    request: "这个任务完全交由 DevSpace 去完成",
    intent: "implement",
    directToolsEnabled: false,
    readOnlyLab: false,
  }).route,
  "delegated",
);

assert.equal(
  decideImplementationRoute({
    request: "普通实现任务",
    intent: "implement",
    requestedRoute: "direct",
    directToolsEnabled: true,
    readOnlyLab: false,
  }).route,
  "direct",
);
