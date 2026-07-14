import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { git } from "./git.js";

export type AcceptanceVerdict = "PASS" | "FAIL";
export type WorkspaceChangeSnapshot = Map<string, string>;

export function parseAcceptanceVerdict(response: string): AcceptanceVerdict {
  const match = /^ACCEPTANCE:\s*(PASS|FAIL)\s*$/im.exec(response);
  return match?.[1]?.toUpperCase() === "PASS" ? "PASS" : "FAIL";
}

export async function snapshotWorkspaceChanges(workspaceRoot: string): Promise<WorkspaceChangeSnapshot> {
  const output = (await git(workspaceRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).stdout;
  const entries = output.split("\0");
  const paths = new Map<string, string>();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    paths.set(path, status);
    if (/[RC]/.test(status)) {
      const sourcePath = entries[index + 1];
      if (sourcePath) paths.set(sourcePath, `${status}:source`);
      index += 1;
    }
  }

  const snapshot: WorkspaceChangeSnapshot = new Map();
  for (const [path, status] of paths) {
    const content = await readFile(resolve(workspaceRoot, path)).catch(() => undefined);
    const digest = createHash("sha256")
      .update(status)
      .update("\0")
      .update(content ?? Buffer.from("<missing>"))
      .digest("hex");
    snapshot.set(path, digest);
  }
  return snapshot;
}

export function changedFilesSince(
  before: WorkspaceChangeSnapshot,
  after: WorkspaceChangeSnapshot,
): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return Array.from(paths)
    .filter((path) => before.get(path) !== after.get(path))
    .sort();
}

export function buildAcceptancePrompt(input: {
  taskRelativePath: string;
  implementationResponse?: string;
}): string {
  return [
    `Independently verify the completed task: ${input.taskRelativePath}`,
    "Inspect the actual Git diff and run the task's focused verification. Do not modify files.",
    "Treat the task acceptance criteria and repository instructions as authoritative.",
    "End with exactly one explicit marker: ACCEPTANCE: PASS or ACCEPTANCE: FAIL.",
    "A PASS requires concrete evidence for every material criterion; uncertainty fails closed.",
    input.implementationResponse ? "Implementation report:" : undefined,
    input.implementationResponse?.slice(-6_000),
  ].filter((line): line is string => Boolean(line)).join("\n\n");
}
