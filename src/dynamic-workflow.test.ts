import assert from "node:assert/strict";
import { assessCodexWorkflowBudget } from "./codex-quota.js";
import { buildControlledDynamicWorkflow } from "./dynamic-workflow.js";

const readyQuota = assessCodexWorkflowBudget({
  snapshot: {
    primary: { usedPercent: 5, windowDurationMins: 300 },
    secondary: { usedPercent: 5, windowDurationMins: 10_080 },
  },
  taskContent: "Implement a focused source change.",
  model: "gpt-5.6-terra",
  thinking: "medium",
});
const blockedQuota = assessCodexWorkflowBudget({
  snapshot: {
    primary: { usedPercent: 99, windowDurationMins: 300 },
    secondary: { usedPercent: 99, windowDurationMins: 10_080 },
  },
  taskContent: "Implement a large architecture migration.",
  model: "gpt-5.6-sol",
  thinking: "ultra",
});

const direct = buildControlledDynamicWorkflow({
  intent: "implement",
  requestedRoute: "direct",
  taskContent: "Update a documentation workflow.",
});
assert.deepEqual(stage(direct, "implement").allowedExecutors, ["devspace"]);
assert.equal(stage(direct, "accept").preferredExecutor, "devspace");
assert.equal(direct.policy.pushAllowed, false);
assert.equal(direct.policy.mayEscalatePermissions, false);

const adaptiveReady = buildControlledDynamicWorkflow({
  intent: "implement",
  requestedRoute: "adaptive",
  taskContent: "Implement a focused source change.",
  quota: readyQuota,
});
assert.deepEqual(stage(adaptiveReady, "implement").allowedExecutors, [
  "devspace",
  "codex",
]);
assert.equal(stage(adaptiveReady, "implement").preferredExecutor, "devspace");

const adaptiveBlocked = buildControlledDynamicWorkflow({
  intent: "implement",
  requestedRoute: "adaptive",
  taskContent: "Implement a focused source change.",
  quota: blockedQuota,
});
assert.deepEqual(stage(adaptiveBlocked, "implement").allowedExecutors, ["devspace"]);
assert.equal(adaptiveBlocked.status, "active");

const delegatedBlocked = buildControlledDynamicWorkflow({
  intent: "implement",
  requestedRoute: "delegated",
  taskContent: "Implement a large architecture migration.",
  quota: blockedQuota,
});
assert.deepEqual(stage(delegatedBlocked, "implement").allowedExecutors, []);
assert.equal(stage(delegatedBlocked, "implement").status, "blocked");
assert.equal(delegatedBlocked.status, "blocked");

const riskSensitive = buildControlledDynamicWorkflow({
  intent: "implement",
  requestedRoute: "delegated",
  taskContent: "Change OAuth authorization and database migration behavior.",
  quota: readyQuota,
});
assert.equal(stage(riskSensitive, "accept").preferredExecutor, "codex");
assert.match(stage(riskSensitive, "verify").reason, /protected-domain/);

function stage(
  workflow: ReturnType<typeof buildControlledDynamicWorkflow>,
  kind: string,
) {
  const result = workflow.stages.find((candidate) => candidate.kind === kind);
  assert.ok(result, `missing stage: ${kind}`);
  return result;
}
