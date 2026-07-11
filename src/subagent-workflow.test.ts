import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSubagentTaskPrompt,
  parseSubagentTaskRouting,
  resolveSubagentTask,
} from "./subagent-workflow.js";

const root = await mkdtemp(join(tmpdir(), "devspace-subagent-workflow-test-"));
const taskDir = join(root, "reports", "devspace-workflow", "codex-task");
await mkdir(taskDir, { recursive: true });

const taskPath = join(taskDir, "gpt55-ultra_demo_2026-07-08.md");
await writeFile(taskPath, [
  "---",
  "recommended_model: GPT-5.5",
  "recommended_effort: Ultra",
  "routing_prefix: gpt55-ultra",
  "---",
  "",
  "## Copy Prompt For Codex",
  "- Model: GPT-5.5",
  "- Effort: Ultra",
  "",
  "## Codex Task",
  "Do the work.",
].join("\n"));

{
  const routing = parseSubagentTaskRouting(await readFile(taskPath, "utf8"));
  assert.equal(routing.recommendedModel, "GPT-5.5");
  assert.equal(routing.recommendedEffort, "Ultra");
  assert.equal(routing.model, "gpt-5.5");
  assert.equal(routing.thinking, "xhigh");
}

for (const testCase of [
  { model: "GPT-5.6 Sol", effort: "Ultra", expectedModel: "gpt-5.6-sol", expectedThinking: "ultra" },
  { model: "GPT-5.6 Terra", effort: "Max", expectedModel: "gpt-5.6-terra", expectedThinking: "max" },
  { model: "GPT-5.6 Luna", effort: "Ultra", expectedModel: "gpt-5.6-luna", expectedThinking: "max" },
  { model: "GPT-5.6", effort: "Medium", expectedModel: "gpt-5.6-terra", expectedThinking: "medium" },
]) {
  const routing = parseSubagentTaskRouting([
    "---",
    `recommended_model: ${testCase.model}`,
    `recommended_effort: ${testCase.effort}`,
    "---",
  ].join("\n"));
  assert.equal(routing.model, testCase.expectedModel);
  assert.equal(routing.thinking, testCase.expectedThinking);
}

{
  const task = await resolveSubagentTask({ workspaceRoot: root, task: "latest" });
  assert.equal(task.path, taskPath);
  assert.equal(task.relativePath, "reports/devspace-workflow/codex-task/gpt55-ultra_demo_2026-07-08.md");
  assert.equal(task.routing.model, "gpt-5.5");
}

{
  const prompt = buildSubagentTaskPrompt({
    taskRelativePath: "reports/devspace-workflow/codex-task/task.md",
    extraPrompt: "先跑 focused tests。",
  });
  assert.match(prompt, /Read and execute this Codex task file/);
  assert.match(prompt, /source workflow report, read that complete report before editing/);
  assert.match(prompt, /User-visible Result, Deliverables, Scope/);
  assert.match(prompt, /check every acceptance criterion and Final Check item/);
  assert.match(prompt, /user_visible_result, deliverables, changed_files/);
  assert.match(prompt, /Additional user instruction: 先跑 focused tests。/);
  assert.doesNotMatch(prompt, /--model/);
}

await assert.rejects(
  () => resolveSubagentTask({ workspaceRoot: root, task: "../outside.md" }),
  /reports\/devspace-workflow\/codex-task/,
);
