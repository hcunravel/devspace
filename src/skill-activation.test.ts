import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSyntheticSourceInfo, type Skill } from "@earendil-works/pi-coding-agent";
import { activateSkill, resolveSkill, searchSkills } from "./skill-activation.js";

const root = await mkdtemp(join(tmpdir(), "devspace-skill-activation-test-"));
try {
  const project = join(root, "project");
  const skillDir = join(project, ".agents", "skills", "review");
  const filePath = join(skillDir, "SKILL.md");
  await mkdir(skillDir, { recursive: true });
  await writeFile(filePath, "# Review\n\nInspect carefully.\n");
  const loaded: Skill = {
    name: "review",
    description: "Review code.",
    filePath,
    baseDir: skillDir,
    sourceInfo: createSyntheticSourceInfo(filePath, { source: "test" }),
    disableModelInvocation: false,
  };

  const all = searchSkills({ workspaceRoot: project, skills: [loaded] });
  assert.equal(all[0]?.name, "plan");
  assert.equal(resolveSkill({ workspaceRoot: project, skills: [loaded], nameOrAlias: "/plan" })?.source, "system");

  const system = activateSkill({
    workspaceRoot: project,
    skills: [loaded],
    nameOrAlias: "/plan",
    topic: "a refactor",
  });
  assert.equal(system?.skill.name, "plan");
  assert.match(system?.text ?? "", /Activated skill: plan/);
  assert.equal(system?.skill.loadedSkill, undefined);

  const projectSkill = activateSkill({
    workspaceRoot: project,
    skills: [loaded],
    nameOrAlias: "review",
    topic: "the change",
  });
  assert.equal(projectSkill?.skill.loadedSkill, loaded);
  assert.match(projectSkill?.instructions ?? "", /Inspect carefully/);
} finally {
  await rm(root, { recursive: true, force: true });
}
