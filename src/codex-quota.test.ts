import assert from "node:assert/strict";
import {
  assessCodexQuota,
  assessCodexWorkflowBudget,
  CodexQuotaPreflightCache,
  CodexWorkflowBudgetPreflightCache,
  estimateCodexTaskDemand,
  formatCodexQuotaAssessment,
  formatCodexWorkflowBudget,
  routeCodexAcceptance,
} from "./codex-quota.js";

const small = estimateCodexTaskDemand({
  taskContent: "Change src/parser.ts and test/parser.test.ts.",
  model: "gpt-5.6-luna",
  thinking: "low",
});
assert.equal(small.size, "small");
assert.equal(small.requiredPrimaryRemainingPercent, 12);

const expensive = estimateCodexTaskDemand({
  taskContent: `${"Architecture migration. ".repeat(1_100)} src/a.ts src/b.ts src/c.ts`,
  model: "gpt-5.6-sol",
  thinking: "ultra",
});
assert.equal(expensive.size, "large");
assert.equal(expensive.requiredPrimaryRemainingPercent, 59);

const ready = assessCodexQuota({
  snapshot: {
    primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 30, windowDurationMins: 10_080, resetsAt: 1_800_100_000 },
  },
  taskContent: "Change src/parser.ts.",
  model: "gpt-5.6-luna",
  thinking: "low",
});
assert.equal(ready.verdict, "READY");
assert.equal(ready.primaryRemainingPercent, 80);

const caution = assessCodexQuota({
  snapshot: {
    primary: { usedPercent: 82 },
    secondary: { usedPercent: 70 },
  },
  taskContent: "Change src/parser.ts.",
  model: "gpt-5.6-luna",
  thinking: "low",
});
assert.equal(caution.verdict, "CAUTION");

const blocked = assessCodexQuota({
  snapshot: {
    primary: { usedPercent: 91 },
    secondary: { usedPercent: 27 },
  },
  taskContent: "Change src/parser.ts and test/parser.test.ts.",
  model: "gpt-5.6-sol",
  thinking: "ultra",
});
assert.equal(blocked.verdict, "BLOCKED");
assert.match(formatCodexQuotaAssessment(blocked), /Five-hour remaining: 9%/);

const weeklyOnly = assessCodexQuota({
  snapshot: { primary: { usedPercent: 45, windowDurationMins: 10_080 } },
  taskContent: "Small task.",
});
assert.equal(weeklyOnly.verdict, "READY");
assert.equal(weeklyOnly.secondaryRemainingPercent, 55);
assert.equal(weeklyOnly.primaryRemainingPercent, undefined);

const reversedWindows = assessCodexQuota({
  snapshot: {
    primary: { usedPercent: 45, windowDurationMins: 10_080 },
    secondary: { usedPercent: 25, windowDurationMins: 300 },
  },
  taskContent: "Small task.",
});
assert.equal(reversedWindows.primaryRemainingPercent, 75);
assert.equal(reversedWindows.secondaryRemainingPercent, 55);

const unavailable = assessCodexQuota({
  snapshot: {},
  taskContent: "Small task.",
});
assert.equal(unavailable.verdict, "UNAVAILABLE");

let preflightLoads = 0;
const preflights = new CodexQuotaPreflightCache(1_000);
const preflightInput = { workspaceId: "ws-1", taskContent: "Change src/parser.ts.", model: "gpt-5.6-luna", thinking: "low" };
const loadReady = async () => {
  preflightLoads += 1;
  return ready;
};
assert.equal((await preflights.assess(preflightInput, loadReady, 100)).reused, false);
assert.equal((await preflights.assess(preflightInput, loadReady, 500)).reused, true);
assert.equal(preflightLoads, 1);
assert.equal((await preflights.assess(preflightInput, loadReady, 1_101)).reused, false);
assert.equal(preflightLoads, 2);

const lowRiskAcceptance = routeCodexAcceptance({
  taskContent: "Update one documentation paragraph.",
  primaryRemainingPercent: 80,
});
assert.equal(lowRiskAcceptance.risk, "low");
assert.equal(lowRiskAcceptance.model, "gpt-5.6-luna");
assert.equal(lowRiskAcceptance.thinking, "medium");

const highRiskAcceptance = routeCodexAcceptance({
  taskContent: "Change OAuth database migration and commit finalization.",
  primaryRemainingPercent: 80,
});
assert.equal(highRiskAcceptance.risk, "high");
assert.equal(highRiskAcceptance.model, "gpt-5.6-terra");
assert.equal(highRiskAcceptance.thinking, "high");

const workflowReady = assessCodexWorkflowBudget({
  snapshot: {
    primary: { usedPercent: 5, windowDurationMins: 300 },
    secondary: { usedPercent: 5, windowDurationMins: 10_080 },
  },
  taskContent: "Update one documentation paragraph.",
  model: "gpt-5.6-luna",
  thinking: "low",
});
assert.equal(workflowReady.verdict, "READY");
assert.equal(workflowReady.budget.acceptance.risk, "low");
assert.equal(workflowReady.budget.totalRequiredPrimaryRemainingPercent, 31);
assert.match(formatCodexWorkflowBudget(workflowReady), /Full reserve: 31% five-hour/);

const workflowFitsAfterRoutingDown = assessCodexWorkflowBudget({
  snapshot: {
    primary: { usedPercent: 70, windowDurationMins: 300 },
    secondary: { usedPercent: 20, windowDurationMins: 10_080 },
  },
  taskContent: "Update one documentation paragraph.",
  model: "gpt-5.6-luna",
  thinking: "low",
});
assert.equal(workflowFitsAfterRoutingDown.budget.acceptance.thinking, "low");
assert.equal(workflowFitsAfterRoutingDown.budget.totalRequiredPrimaryRemainingPercent, 27);
assert.equal(workflowFitsAfterRoutingDown.verdict, "CAUTION");

const workflowBlocked = assessCodexWorkflowBudget({
  snapshot: {
    primary: { usedPercent: 80, windowDurationMins: 300 },
    secondary: { usedPercent: 20, windowDurationMins: 10_080 },
  },
  taskContent: "Update one documentation paragraph.",
  model: "gpt-5.6-luna",
  thinking: "low",
});
assert.equal(workflowBlocked.verdict, "BLOCKED");

let workflowBudgetLoads = 0;
const workflowPreflights = new CodexWorkflowBudgetPreflightCache(1_000);
const workflowInput = {
  workspaceId: "ws-budget",
  taskContent: "Update one documentation paragraph.",
  model: "gpt-5.6-luna",
  thinking: "low",
};
const loadWorkflowReady = async () => {
  workflowBudgetLoads += 1;
  return workflowReady;
};
assert.equal((await workflowPreflights.assess(workflowInput, loadWorkflowReady, 100)).reused, false);
assert.equal((await workflowPreflights.assess(workflowInput, loadWorkflowReady, 500)).reused, true);
assert.equal(workflowBudgetLoads, 1);
