import assert from "node:assert/strict";
import {
  classifyWorkflowError,
  formatStructuredWorkflowError,
  withAutomaticRecovery,
} from "./workflow-errors.js";

const quota = classifyWorkflowError(new Error("Codex quota has 10% remaining."));
assert.equal(quota.code, "QUOTA_BLOCKED");
assert.equal(quota.retryable, false);
assert.equal(quota.recoveryAction, "WAIT_FOR_QUOTA");

const lease = classifyWorkflowError(new Error("Writer lease expired. Call resume_task."));
assert.equal(lease.code, "WRITER_LEASE_EXPIRED");
assert.equal(lease.recoveryAction, "RESUME_TASK");

const busy = classifyWorkflowError(new Error("SQLITE_BUSY: database is locked"));
assert.equal(busy.code, "DATABASE_BUSY");
assert.equal(busy.retryable, true);
assert.match(formatStructuredWorkflowError(busy), /\[DATABASE_BUSY\]/);

const callLimit = classifyWorkflowError(
  new Error("Workflow Run reached its limit of 8 agent calls."),
);
assert.equal(callLimit.code, "AGENT_CALL_LIMIT");
assert.equal(callLimit.recoveryAction, "SPLIT_TASK");

const oversized = classifyWorkflowError(
  new Error("Agent result is too large and exceeds the configured limit."),
);
assert.equal(oversized.code, "RESULT_TOO_LARGE");
assert.equal(oversized.recoveryAction, "SPLIT_TASK");

const providerFailure = classifyWorkflowError(
  new Error("codex agent execution failed: provider exited"),
);
assert.equal(providerFailure.code, "PROVIDER_EXECUTION_FAILED");
assert.equal(providerFailure.retryable, false);

let attempts = 0;
const recovered = await withAutomaticRecovery(async () => {
  attempts += 1;
  if (attempts === 1) throw new Error("ECONNRESET");
  return "ok";
}, { maxRetries: 1, delayMs: 0 });
assert.equal(recovered.value, "ok");
assert.equal(recovered.attempts, 2);
assert.equal(recovered.recoveries[0]?.code, "CONNECTION_RESET");

let authorizationAttempts = 0;
await assert.rejects(
  () => withAutomaticRecovery(async () => {
    authorizationAttempts += 1;
    throw new Error("OAuth authorization failed.");
  }, { maxRetries: 3, delayMs: 0 }),
  (error: unknown) => classifyWorkflowError(error).code === "AUTHORIZATION_FAILED",
);
assert.equal(authorizationAttempts, 1);
