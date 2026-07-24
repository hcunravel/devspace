import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { isPathInsideRoot } from "./roots.js";
import { formatPathForPrompt } from "./skills.js";

export interface SearchableSkill {
  name: string;
  description: string;
  source: "system" | "project" | "global" | "other";
  path: string;
  filePath?: string;
  instructions?: string;
  loadedSkill?: Skill;
}

export interface ActivatedSkill {
  skill: SearchableSkill;
  instructions: string;
  constraints: string[];
  recommendedFirstAction: string;
  text: string;
}

const SYSTEM_SKILLS: SearchableSkill[] = [
  {
    name: "plan",
    description: "Create, resume, and maintain a durable implementation plan before code changes.",
    source: "system",
    path: "skill://devspace/system/plan",
    instructions: [
      "# DevSpace Plan", "", "Use for /plan or explicit implementation planning.",
      "Call get_plan first. Inspect read-only. Persist the complete plan with update_plan.",
      "Do not modify project files while planning.",
      "End user-facing planning reports with ## Codex Task when implementation work is produced.",
    ].join("\n"),
  },
  {
    name: "goal",
    description: "Define and maintain a durable, verifiable project goal across sessions.",
    source: "system",
    path: "skill://devspace/system/goal",
    instructions: [
      "# DevSpace Goal", "", "Use for /goal or explicit durable cross-session objectives.",
      "Call get_goal first. Do not silently replace an active goal.",
      "Track objective, scope, success criteria, verification, stop conditions, status, and summary.",
    ].join("\n"),
  },
  {
    name: "codex-task",
    description: "Generate a Codex-ready task with Codex Routing and copy prompt.",
    source: "system",
    path: "skill://devspace/system/codex-task",
    instructions: [
      "# Codex Task", "", "Use for /codex-task. Select a source workflow report or ask the user when ambiguous.",
      "Allowed sources include grill, diagnose, plan, and acceptance reports.",
      "Every generated task must include Copy Prompt For Codex, Codex Routing, Scope, Verification, Rollback, and Risks.",
      "Codex Routing is advisory for the human operator; Codex will not auto-switch models from the file.",
    ].join("\n"),
  },
  {
    name: "acceptance",
    description: "Verify completed direct DevSpace or delegated Codex work against its source task, evidence, scope, and verification requirements.",
    source: "system",
    path: "skill://devspace/system/acceptance",
    instructions: [
      "# DevSpace Acceptance", "", "Use for /acceptance or explicit implementation result验收.",
      "Read the source task first when one exists. Inspect git status, changed files, focused tests, and artifacts needed by the task.",
      "Do not modify project files during acceptance except writing an acceptance report.",
      "Verdict must be PASS, FAIL, or NEEDS_FIX.",
      "Write the report with create_acceptance_report under reports/devspace-workflow/acceptance/ and include exact acceptedFiles.",
      "For PASS, call commit_accepted_task. It follows the server's standing commit policy and still commits only exact accepted files. Never push automatically.",
    ].join("\n"),
  },
];

export function searchSkills(input: {
  workspaceRoot: string;
  skills: Skill[];
  query?: string;
  limit?: number;
}): SearchableSkill[] {
  const query = input.query?.trim().toLowerCase();
  const all = [...SYSTEM_SKILLS, ...dedupeSkills(input.workspaceRoot, input.skills)];
  return (query
    ? all.filter((skill) => [skill.name, skill.description, skill.path].some((value) => value.toLowerCase().includes(query)))
    : all
  ).slice(0, input.limit ?? 24);
}

export function resolveSkill(input: {
  workspaceRoot: string;
  skills: Skill[];
  nameOrAlias: string;
}): SearchableSkill | undefined {
  const name = normalizeSkillName(input.nameOrAlias);
  return searchSkills({ ...input, limit: 200 }).find((skill) => normalizeSkillName(skill.name) === name);
}

export function skillInstructions(skill: SearchableSkill): string {
  if (skill.instructions !== undefined) return skill.instructions;
  if (!skill.filePath) throw new Error(`Skill ${skill.name} has no readable file path.`);
  return readFileSync(skill.filePath, "utf8");
}

export function activateSkill(input: {
  workspaceRoot: string;
  skills: Skill[];
  nameOrAlias: string;
  topic: string;
}): ActivatedSkill | undefined {
  const skill = resolveSkill(input);
  if (!skill) return undefined;
  const instructions = skillInstructions(skill);
  const constraints = skillConstraints(skill.name);
  const recommendedFirstAction = recommendedSkillFirstAction(skill.name, input.topic);
  return {
    skill,
    instructions,
    constraints,
    recommendedFirstAction,
    text: [
      `Activated skill: ${skill.name}`,
      `Skill path: ${skill.path}`,
      `Topic: ${input.topic}`,
      "", "Skill instructions:", instructions.trim(), "", "Execution constraints:",
      ...constraints.map((constraint) => `- ${constraint}`),
      "", "Recommended first action:", recommendedFirstAction,
    ].join("\n"),
  };
}

function dedupeSkills(workspaceRoot: string, skills: Skill[]): SearchableSkill[] {
  const byName = new Map<string, SearchableSkill>();
  for (const skill of skills) {
    const item: SearchableSkill = {
      name: skill.name,
      description: skill.description,
      source: classifySkillSource(workspaceRoot, skill.filePath),
      path: formatPathForPrompt(skill.filePath),
      filePath: skill.filePath,
      loadedSkill: skill,
    };
    const key = normalizeSkillName(skill.name);
    const previous = byName.get(key);
    if (!previous || skillPriority(item.source) < skillPriority(previous.source)) byName.set(key, item);
  }
  return Array.from(byName.values()).sort(
    (a, b) => skillPriority(a.source) - skillPriority(b.source) || a.name.localeCompare(b.name),
  );
}

function normalizeSkillName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

function classifySkillSource(workspaceRoot: string, filePath: string): SearchableSkill["source"] {
  const projectSkills = resolve(workspaceRoot, ".agents", "skills");
  const globalSkills = resolve(homedir(), ".codex", "skills");
  if (isPathInsideRoot(filePath, projectSkills)) return "project";
  if (isPathInsideRoot(filePath, globalSkills)) return "global";
  return "other";
}

function skillPriority(source: SearchableSkill["source"]): number {
  return source === "system" ? 0 : source === "project" ? 1 : source === "global" ? 2 : 3;
}

function recommendedSkillFirstAction(skillName: string, topic: string): string {
  switch (skillName) {
    case "grill-me":
      return `Ask the first question about the user's desired outcome for ${topic}. Provide your recommended answer with the question.`;
    case "diagnose":
      return `Start with a read-only reproduction/evidence question for ${topic}. If the codebase can answer it, inspect relevant files before asking.`;
    case "zoom-out":
      return `Give a concise high-level framing for ${topic}, then identify the first concrete question needed to reduce ambiguity.`;
    default:
      return `Begin applying the ${skillName} skill to ${topic}.`;
  }
}

function skillConstraints(skillName: string): string[] {
  switch (skillName) {
    case "grill-me":
      return [
        "Ask one question at a time.", "Provide a recommended answer for every question.",
        "Do not implement changes.", "Do not write files.",
        "Inspect the codebase instead of asking when the answer is discoverable locally.",
      ];
    case "diagnose":
      return [
        "Read-only diagnosis only.", "Collect evidence before proposing a cause.",
        "Do not edit, write, install dependencies, manage services, or change runtime config.",
        "End with root cause, evidence, impact, and a Codex-ready fix prompt.",
      ];
    case "zoom-out":
      return [
        "Read-only analysis only.", "Prefer codebase evidence when available.",
        "Explain system shape, tradeoffs, and next decision points.", "Do not implement changes.",
      ];
    default:
      return [
        "Follow the skill instructions.",
        "Do not write files unless the user explicitly asks and the active DevSpace mode permits it.",
      ];
  }
}
