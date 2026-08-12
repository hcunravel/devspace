import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { createReviewCheckpointManager } from "./review-checkpoints.js";

const execFileAsync = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "devspace-review-checkpoints-test-"));

try {
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "devspace@example.com"]);
  await git(root, ["config", "user.name", "DevSpace Test"]);
  await writeFile(join(root, "README.md"), "hello\n");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "Initial commit"]);

  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_review", root });

  const clean = await manager.reviewChanges({ workspaceId: "ws_review", root });
  assert.equal(clean.summary.files, 0);
  assert.equal(clean.patch, "");
  assert.match(clean.result, /No changes/);

  await writeFile(join(root, "README.md"), "hello\nworld\n");
  await writeFile(join(root, "new.txt"), "new\n");

  const firstReview = await manager.reviewChanges({
    workspaceId: "ws_review",
    root,
    markReviewed: false,
  });
  assert.equal(firstReview.summary.files, 2);
  assert.equal(firstReview.summary.additions, 2);
  assert.equal(firstReview.summary.removals, 0);
  assert.equal(firstReview.files.some((file) => file.path === "README.md"), true);
  assert.equal(firstReview.files.some((file) => file.path === "new.txt"), true);
  assert.match(firstReview.patch, /world/);

  const stillUnreviewed = await manager.reviewChanges({
    workspaceId: "ws_review",
    root,
    markReviewed: true,
  });
  assert.equal(stillUnreviewed.summary.files, 2);

  const afterReviewed = await manager.reviewChanges({ workspaceId: "ws_review", root });
  assert.equal(afterReviewed.summary.files, 0);

  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "Commit review fixture changes"]);
  const workspaceRoot = join(root, "packages", "app");
  const siblingRoot = join(root, "packages", "other");
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(siblingRoot, { recursive: true });
  await writeFile(join(workspaceRoot, "app.txt"), "app\n");
  await writeFile(join(siblingRoot, "other.txt"), "other\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "Add nested workspaces"]);

  const nestedManager = createReviewCheckpointManager();
  await nestedManager.initializeWorkspace({ workspaceId: "ws_nested", root: workspaceRoot });
  await writeFile(join(workspaceRoot, "app.txt"), "app changed\n");
  await writeFile(join(siblingRoot, "other.txt"), "other changed\n");
  const nestedReview = await nestedManager.reviewChanges({
    workspaceId: "ws_nested",
    root: workspaceRoot,
    markReviewed: false,
  });
  assert.deepEqual(nestedReview.files.map((file) => file.path), ["app.txt"]);
  assert.match(nestedReview.patch, /app changed/);
  assert.doesNotMatch(nestedReview.patch, /other changed/);
} finally {
  await rm(root, { recursive: true, force: true });
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}
