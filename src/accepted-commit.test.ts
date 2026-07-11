import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { acceptedFilesFromReport, commitAcceptedTask } from "./accepted-commit.js";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "devspace-accepted-commit-test-"));

async function git(args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd: root })).stdout.trim();
}

try {
  await git(["init"]);
  await git(["config", "user.name", "DevSpace Test"]);
  await git(["config", "user.email", "devspace@example.test"]);
  await writeFile(join(root, "README.md"), "base\n");
  await git(["add", "README.md"]);
  await git(["commit", "-m", "Initial commit"]);

  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "feature.ts"), "export const value = 1;\n");
  await writeFile(join(root, "unrelated.txt"), "leave me\n");
  const acceptanceDir = join(root, "reports", "devspace-workflow", "acceptance");
  await mkdir(acceptanceDir, { recursive: true });
  const acceptancePath = join(acceptanceDir, "pass_feature.md");
  await writeFile(acceptancePath, [
    "# Acceptance",
    "",
    "Verdict: PASS",
    "",
    "## Accepted Files",
    "",
    "- `src/feature.ts`",
    "",
    "## Evidence",
    "",
    "- tests passed",
  ].join("\n"));

  assert.deepEqual(acceptedFilesFromReport(await readFile(acceptancePath, "utf8")), ["src/feature.ts"]);
  const preview = await commitAcceptedTask({
    workspaceRoot: root,
    acceptance: "pass_feature.md",
    message: "feat: add accepted feature",
  });
  assert.equal(preview.committed, false);
  assert.deepEqual(preview.files, ["src/feature.ts"]);
  assert.equal(await git(["diff", "--cached", "--name-only"]), "");

  const committed = await commitAcceptedTask({
    workspaceRoot: root,
    acceptance: "pass_feature.md",
    message: "feat: add accepted feature",
    confirm: true,
  });
  assert.equal(committed.committed, true);
  assert.match(committed.commit ?? "", /^[0-9a-f]{40}$/);
  assert.equal(await git(["show", "--pretty=", "--name-only", "HEAD"]), "src/feature.ts");
  assert.match(await git(["status", "--short"]), /\?\? unrelated\.txt/);

  await assert.rejects(
    () => commitAcceptedTask({
      workspaceRoot: root,
      acceptance: "pass_feature.md",
      files: ["unrelated.txt"],
      message: "chore: wrong file",
    }),
    /does not mention file/,
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
