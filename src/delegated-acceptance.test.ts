import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedFilesSince,
  parseAcceptanceVerdict,
  snapshotWorkspaceChanges,
} from "./delegated-acceptance.js";

assert.equal(parseAcceptanceVerdict("checks done\nACCEPTANCE: PASS"), "PASS");
assert.equal(parseAcceptanceVerdict("ACCEPTANCE: FAIL\n- broken"), "FAIL");
assert.equal(parseAcceptanceVerdict("Looks good"), "FAIL");

const root = await mkdtemp(join(tmpdir(), "devspace-delegated-acceptance-"));
try {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init");
  git("config", "user.name", "DevSpace Test");
  git("config", "user.email", "devspace@example.invalid");
  await writeFile(join(root, "existing.txt"), "base\n");
  git("add", "existing.txt");
  git("commit", "-m", "base");

  await writeFile(join(root, "existing.txt"), "user dirty\n");
  const before = await snapshotWorkspaceChanges(root);
  await writeFile(join(root, "existing.txt"), "worker changed\n");
  await writeFile(join(root, "new.txt"), "new\n");
  const after = await snapshotWorkspaceChanges(root);
  assert.deepEqual(changedFilesSince(before, after), ["existing.txt", "new.txt"]);
} finally {
  await rm(root, { recursive: true, force: true });
}
