import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectRuntimeDiagnostics } from "./runtime-diagnostics.js";

const stateDir = mkdtempSync(join(tmpdir(), "devspace-runtime-diagnostics-"));
try {
  const diagnostics = collectRuntimeDiagnostics(stateDir);
  assert.equal(diagnostics.workflow.activeTasks, 0);
  assert.equal(diagnostics.workflow.activeWriters, 0);
  assert.equal(diagnostics.agents.active, 0);
  assert.equal(diagnostics.agents.workflowActive, 0);
  assert.equal(diagnostics.agents.workflowFailed, 0);
  assert.ok(diagnostics.process.rssMb > 0);
} finally {
  rmSync(stateDir, { recursive: true, force: true });
}
