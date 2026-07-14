import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSyntheticSourceInfo, type Skill } from "@earendil-works/pi-coding-agent";
import {
  createAcceptanceReport,
  createCodexTask,
  createWorkflowGoal,
  getWorkflowPlan,
  getWorkflowGoal,
  resolveWorkflowSkill,
  searchWorkflowSkills,
  skillInstructions,
  updateWorkflowPlan,
  writeWorkflowReport,
} from "./workflow-core.js";
import { workspaceStateKey } from "./workflow-state-store.js";

const root = await mkdtemp(join(tmpdir(), "devspace-workflow-core-test-"));
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;

function fakeSkill(input: {
  name: string;
  description: string;
  filePath: string;
}): Skill {
  return {
    name: input.name,
    description: input.description,
    filePath: input.filePath,
    baseDir: input.filePath.replace(/\/SKILL\.md$/, ""),
    sourceInfo: createSyntheticSourceInfo(input.filePath, { source: "test" }),
    disableModelInvocation: false,
  };
}

try {
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  const workspaceRoot = join(root, "project");
  const stateDir = join(root, "state");
  const projectSkillDir = join(workspaceRoot, ".agents", "skills", "grill-me");
  const globalSkillDir = join(root, ".codex", "skills", "grill-me");
  await mkdir(projectSkillDir, { recursive: true });
  await mkdir(globalSkillDir, { recursive: true });
  await writeFile(join(projectSkillDir, "SKILL.md"), "# Project Grill\n");
  await writeFile(join(globalSkillDir, "SKILL.md"), "# Global Grill\n");

  const skills = [
    fakeSkill({
      name: "grill-me",
      description: "Global duplicate should lose.",
      filePath: join(globalSkillDir, "SKILL.md"),
    }),
    fakeSkill({
      name: "grill-me",
      description: "Project duplicate should win.",
      filePath: join(projectSkillDir, "SKILL.md"),
    }),
  ];

  const found = searchWorkflowSkills({ workspaceRoot, skills, query: "grill" });
  assert.equal(found[0]?.name, "grill-me");
  assert.equal(found[0]?.source, "project");
  assert.equal(found.some((skill) => skill.name === "plan" && skill.source === "system"), false);

  const planSkill = resolveWorkflowSkill({ workspaceRoot, skills, nameOrAlias: "/plan" });
  assert.equal(planSkill?.source, "system");
  assert.match(skillInstructions(planSkill!), /DevSpace Plan/);

  const acceptanceSkill = resolveWorkflowSkill({ workspaceRoot, skills, nameOrAlias: "/acceptance" });
  assert.equal(acceptanceSkill?.source, "system");
  assert.match(skillInstructions(acceptanceSkill!), /DevSpace Acceptance/);

  const projectSkill = resolveWorkflowSkill({ workspaceRoot, skills, nameOrAlias: "grill-me" });
  assert.equal(projectSkill?.source, "project");
  assert.equal(skillInstructions(projectSkill!), "# Project Grill\n");

  assert.equal(await getWorkflowPlan(stateDir, workspaceRoot), undefined);
  const plan = await updateWorkflowPlan(stateDir, workspaceRoot, {
    expectedRevision: 0,
    title: "Phase 1",
    scopeIn: ["workflow reports"],
    scopeOut: ["runtime state"],
    validation: ["npm test"],
    risks: ["routing drift"],
    status: "active",
    steps: [
      { step: "Implement workflow core", status: "in_progress" },
      { step: "Verify", status: "pending" },
    ],
  });
  assert.equal(plan.revision, 1);
  await assert.rejects(
    () => updateWorkflowPlan(stateDir, workspaceRoot, {
      expectedRevision: 0,
      title: "stale",
      scopeIn: [],
      scopeOut: [],
      validation: [],
      risks: [],
      status: "active",
      steps: [{ step: "stale", status: "pending" }],
    }),
    /Plan revision conflict/,
  );

  const concurrent = await Promise.allSettled([
    updateWorkflowPlan(stateDir, workspaceRoot, {
      expectedRevision: 1,
      title: "Concurrent A",
      scopeIn: [], scopeOut: [], validation: [], risks: [], status: "active",
      steps: [{ step: "A", status: "in_progress" }],
    }),
    updateWorkflowPlan(stateDir, workspaceRoot, {
      expectedRevision: 1,
      title: "Concurrent B",
      scopeIn: [], scopeOut: [], validation: [], risks: [], status: "active",
      steps: [{ step: "B", status: "in_progress" }],
    }),
  ]);
  assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(concurrent.filter((result) => result.status === "rejected").length, 1);

  const planRevision = (await getWorkflowPlan(stateDir, workspaceRoot))!.revision;
  await Promise.all([
    updateWorkflowPlan(stateDir, workspaceRoot, {
      expectedRevision: planRevision,
      title: "Plan and goal coexist",
      scopeIn: [], scopeOut: [], validation: [], risks: [], status: "active",
      steps: [{ step: "Plan", status: "in_progress" }],
    }),
    createWorkflowGoal(stateDir, workspaceRoot, {
      objective: "Durable objective",
      scopeIn: [], scopeOut: [], successCriteria: ["survives"], verification: [], stopConditions: [],
    }),
  ]);
  assert.equal((await getWorkflowPlan(stateDir, workspaceRoot))?.title, "Plan and goal coexist");
  assert.equal((await getWorkflowGoal(stateDir, workspaceRoot))?.objective, "Durable objective");

  const legacyStateDir = join(root, "legacy-state");
  const legacyWorkspace = join(root, "legacy-workspace");
  await mkdir(join(legacyStateDir, "workflow-core"), { recursive: true });
  await writeFile(
    join(legacyStateDir, "workflow-core", `${workspaceStateKey(legacyWorkspace)}.json`),
    JSON.stringify({ plan: { ...plan, title: "Imported legacy plan" } }),
  );
  assert.equal((await getWorkflowPlan(legacyStateDir, legacyWorkspace))?.title, "Imported legacy plan");

  const invalidStateDir = join(root, "invalid-legacy-state");
  const invalidWorkspace = join(root, "invalid-legacy-workspace");
  await mkdir(join(invalidStateDir, "workflow-core"), { recursive: true });
  await writeFile(
    join(invalidStateDir, "workflow-core", `${workspaceStateKey(invalidWorkspace)}.json`),
    "{invalid",
  );
  await assert.rejects(
    () => getWorkflowPlan(invalidStateDir, invalidWorkspace),
    /Invalid legacy workflow state/,
  );

  const uniqueReportRoot = join(root, "unique-reports");
  const firstPlanReport = await writeWorkflowReport({
    workspaceRoot: uniqueReportRoot,
    type: "plan",
    topic: "Doc only summary",
    content: "## Codex Task\n\nDocumentation only.",
  });
  const secondPlanReport = await writeWorkflowReport({
    workspaceRoot: uniqueReportRoot,
    type: "plan",
    topic: "Doc only summary",
    content: "## Codex Task\n\nDocumentation only, second run.",
  });
  assert.notEqual(firstPlanReport.path, secondPlanReport.path);
  await writeWorkflowReport({
    workspaceRoot,
    type: "plan",
    topic: "Doc only summary",
    content: "## Codex Task\n\nDocumentation only.",
  });
  await writeWorkflowReport({
    workspaceRoot,
    type: "diagnose",
    topic: "Risk gate issue",
    content: "## Codex Task\n\nTrading risk gate issue.",
  });

  const ambiguous = await createCodexTask({ workspaceRoot });
  assert.equal(ambiguous.needsSourceSelection, true);
  assert.equal(ambiguous.candidates.length, 2);

  const task = await createCodexTask({ workspaceRoot, source: "Risk gate issue" });
  assert.equal(task.needsSourceSelection, false);
  assert.equal(task.routing.prefix, "gpt56sol-high");
  assert.match(task.relativePath, /^reports\/devspace-workflow\/codex-task\/gpt56sol-high_/);
  const taskText = await readFile(task.path, "utf8");
  assert.match(taskText, /## Copy Prompt For Codex/);
  assert.match(taskText, /Model: GPT-5\.6 Sol/);
  assert.match(taskText, /Effort: High/);
  assert.match(taskText, /### User-visible Result\nTrading risk gate issue\./);
  assert.match(taskText, /### Deliverables/);
  assert.match(taskText, /Read the complete source report before editing/);
  assert.match(taskText, /#### Source Report Preview\n```markdown/);
  assert.match(taskText, /### Acceptance Criteria/);
  assert.match(taskText, /### Final Check/);
  assert.match(taskText, /Missing or unverifiable information is reported instead of guessed/);

  for (const testCase of [
    { name: "architecture", text: "Architecture redesign", prefix: "gpt56sol-ultra", model: "GPT-5.6 Sol", effort: "Ultra" },
    { name: "multi-file", text: "Bounded multi-file implementation", prefix: "gpt56terra-high", model: "GPT-5.6 Terra", effort: "High" },
    { name: "docs", text: "Documentation only summary", prefix: "gpt56luna-low", model: "GPT-5.6 Luna", effort: "Low" },
    { name: "default", text: "Implement a bounded parser change", prefix: "gpt56terra-medium", model: "GPT-5.6 Terra", effort: "Medium" },
  ]) {
    const caseRoot = join(root, `route-${testCase.name}`);
    await writeWorkflowReport({
      workspaceRoot: caseRoot,
      type: "plan",
      topic: testCase.text,
      content: `## Codex Task\n\n${testCase.text}.`,
    });
    const routed = await createCodexTask({ workspaceRoot: caseRoot });
    assert.equal(routed.needsSourceSelection, false);
    assert.equal(routed.routing.prefix, testCase.prefix);
    assert.equal(routed.routing.model, testCase.model);
    assert.equal(routed.routing.effort, testCase.effort);
  }

  const acceptance = await createAcceptanceReport({
    workspaceRoot,
    verdict: "PASS",
    summary: "Implementation matched the Codex task.",
    acceptedFiles: ["src/feature.ts", "src/feature.test.ts"],
    checks: ["typecheck passed", "tests passed"],
    evidence: ["npm run typecheck", "npm test"],
  });
  assert.equal(acceptance.needsSourceSelection, false);
  assert.equal(acceptance.verdict, "PASS");
  assert.match(acceptance.relativePath, /^reports\/devspace-workflow\/acceptance\/pass_/);
  const acceptanceText = await readFile(acceptance.path, "utf8");
  assert.match(acceptanceText, /Verdict: PASS/);
  assert.match(acceptanceText, /## Accepted Files/);
  assert.match(acceptanceText, /`src\/feature\.ts`/);
  assert.match(acceptanceText, /## Source Task Excerpt/);

  const customAcceptance = await createAcceptanceReport({
    workspaceRoot,
    verdict: "PASS",
    summary: "Custom acceptance body.",
    acceptedFiles: ["src/custom.ts"],
    content: "# Custom Acceptance\n\nThe implementation passed.",
  });
  assert.equal(customAcceptance.needsSourceSelection, false);
  const customAcceptanceText = await readFile(customAcceptance.path, "utf8");
  assert.match(customAcceptanceText, /# Custom Acceptance/);
  assert.match(customAcceptanceText, /## Accepted Files/);
  assert.match(customAcceptanceText, /`src\/custom\.ts`/);
} finally {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  await rm(root, { recursive: true, force: true });
}
