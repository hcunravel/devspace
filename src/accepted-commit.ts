import { existsSync } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import { getGitEligibility, git } from "./git.js";
import { isPathInsideRoot } from "./roots.js";

export interface AcceptedCommitPreview {
  acceptancePath: string;
  acceptanceRelativePath: string;
  files: string[];
  message: string;
  gitRoot: string;
  confirmed: boolean;
  committed: boolean;
  commit?: string;
}

const PROTECTED_PATHS = [
  /(^|\/)\.env(?:\.|$)/i,
  /(^|\/)auth\.json$/i,
  /(^|\/)data\/postgres(?:\/|$)/i,
  /(^|\/)(logs|sessions)(?:\/|$)/i,
  /\.(?:sqlite|sqlite3|db)$/i,
];

export async function commitAcceptedTask(input: {
  workspaceRoot: string;
  acceptance?: string;
  files?: string[];
  message: string;
  confirm?: boolean;
}): Promise<AcceptedCommitPreview> {
  validateCommitMessage(input.message);
  const acceptancePath = await resolveAcceptanceReport(input.workspaceRoot, input.acceptance);
  const acceptanceContent = await readFile(acceptancePath, "utf8");
  if (!/^Verdict:\s*PASS\s*$/im.test(acceptanceContent)) {
    throw new Error("Only a PASS acceptance report can be committed.");
  }

  const files = normalizeAcceptedFiles({
    workspaceRoot: input.workspaceRoot,
    acceptanceContent,
    files: input.files,
  });
  const eligibility = await getGitEligibility(input.workspaceRoot);
  if (!eligibility.ok || !eligibility.gitRoot) {
    throw new Error(eligibility.message ?? "Workspace is not eligible for Git commits.");
  }
  const gitRoot = eligibility.gitRoot;
  if (await realpath(gitRoot) !== await realpath(input.workspaceRoot)) {
    throw new Error("Safe accepted commits require the opened workspace to be the Git repository root.");
  }

  const stagedBefore = splitLines((await git(gitRoot, ["diff", "--cached", "--name-only"])).stdout);
  if (stagedBefore.length > 0) {
    throw new Error(`Refusing to commit while files are already staged: ${stagedBefore.join(", ")}`);
  }
  for (const file of files) {
    const status = (await git(gitRoot, ["status", "--porcelain=v1", "--untracked-files=all", "--", file])).stdout.trim();
    if (!status) throw new Error(`Accepted file has no uncommitted change: ${file}`);
  }

  const preview: AcceptedCommitPreview = {
    acceptancePath,
    acceptanceRelativePath: relative(input.workspaceRoot, acceptancePath),
    files,
    message: input.message.trim(),
    gitRoot,
    confirmed: input.confirm === true,
    committed: false,
  };
  if (!input.confirm) return preview;

  await git(gitRoot, ["add", "--all", "--", ...files]);
  try {
    const staged = splitLines((await git(gitRoot, ["diff", "--cached", "--name-only"])).stdout).sort();
    const expected = [...files].sort();
    if (JSON.stringify(staged) !== JSON.stringify(expected)) {
      throw new Error(`Staged files do not exactly match accepted files. Staged: ${staged.join(", ")}`);
    }
    await git(gitRoot, ["commit", "-m", input.message.trim()]);
  } catch (error) {
    await git(gitRoot, ["reset", "--mixed", "HEAD", "--", ...files]).catch(() => undefined);
    throw error;
  }

  return {
    ...preview,
    committed: true,
    commit: (await git(gitRoot, ["rev-parse", "HEAD"])).stdout.trim(),
  };
}

export function acceptedFilesFromReport(content: string): string[] {
  const heading = /^## Accepted Files\s*$/im.exec(content);
  if (!heading) return [];
  const afterHeading = content.slice(heading.index + heading[0].length);
  const nextHeading = /^##\s+/m.exec(afterHeading);
  const section = nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading;
  return section
    .split(/\r?\n/)
    .map((line) => /^\s*-\s+(.+?)\s*$/.exec(line)?.[1])
    .filter((value): value is string => Boolean(value))
    .map(stripMarkdownPath)
    .filter((value) => value.toLowerCase() !== "none.");
}

async function resolveAcceptanceReport(workspaceRoot: string, requested?: string): Promise<string> {
  const dir = resolve(workspaceRoot, "reports", "devspace-workflow", "acceptance");
  if (!existsSync(dir)) throw new Error("No acceptance report directory exists.");
  if (requested?.trim() && requested.trim() !== "latest") {
    const candidate = requested.startsWith("reports/")
      ? resolve(workspaceRoot, requested)
      : resolve(dir, requested);
    assertAcceptancePath(dir, candidate);
    if (!existsSync(candidate)) throw new Error(`Acceptance report not found: ${requested}`);
    return candidate;
  }

  const entries = await readdir(dir, { withFileTypes: true });
  const candidates = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map(async (entry) => {
      const path = resolve(dir, entry.name);
      return { path, mtimeMs: (await stat(path)).mtimeMs };
    }));
  const latest = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || basename(b.path).localeCompare(basename(a.path)))[0];
  if (!latest) throw new Error("No acceptance report exists.");
  assertAcceptancePath(dir, latest.path);
  return latest.path;
}

function normalizeAcceptedFiles(input: {
  workspaceRoot: string;
  acceptanceContent: string;
  files?: string[];
}): string[] {
  const requested = input.files?.length ? input.files : acceptedFilesFromReport(input.acceptanceContent);
  if (!requested?.length) {
    throw new Error("Acceptance report has no Accepted Files section. Pass the exact accepted files explicitly.");
  }
  const normalized = Array.from(new Set(requested.map((item) => {
    const stripped = stripMarkdownPath(item);
    const absolute = resolve(input.workspaceRoot, stripped);
    if (!isPathInsideRoot(absolute, input.workspaceRoot)) {
      throw new Error(`Accepted file is outside the workspace: ${item}`);
    }
    const relativePath = relative(input.workspaceRoot, absolute);
    if (PROTECTED_PATHS.some((pattern) => pattern.test(relativePath))) {
      throw new Error(`Protected path cannot be committed by this tool: ${relativePath}`);
    }
    if (!input.acceptanceContent.includes(relativePath) && !input.acceptanceContent.includes(absolute)) {
      throw new Error(`Acceptance report does not mention file: ${relativePath}`);
    }
    return relativePath;
  })));
  return normalized.sort();
}

function stripMarkdownPath(value: string): string {
  return value.trim().replace(/^`+|`+$/g, "").replace(/^\.\//, "");
}

function validateCommitMessage(message: string): void {
  const trimmed = message.trim();
  if (!trimmed) throw new Error("Commit message is required.");
  if (trimmed.length > 200) throw new Error("Commit message must be 200 characters or fewer.");
  if (/\r|\n/.test(trimmed)) throw new Error("Commit message must be a single line.");
}

function assertAcceptancePath(dir: string, path: string): void {
  if (!isPathInsideRoot(path, dir)) {
    throw new Error(`Acceptance report must be under reports/devspace-workflow/acceptance/: ${path}`);
  }
}

function splitLines(value: string): string[] {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}
