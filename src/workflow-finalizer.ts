import { commitAcceptedTask, type AcceptedCommitPreview } from "./accepted-commit.js";
import {
  changedFilesSince,
  snapshotWorkspaceChanges,
  type WorkspaceChangeSnapshot,
} from "./delegated-acceptance.js";
import {
  createAcceptanceReport,
  type AcceptanceVerdict,
} from "./workflow-core.js";
import {
  WorkflowControlPlane,
  type WorkSession,
} from "./workflow-control-plane.js";
import {
  WorkflowRunStore,
  type WorkflowRun,
} from "./workflow-run-store.js";
import { WorkflowError } from "./workflow-errors.js";

export interface FinishWorkflowTaskInput {
  stateDir: string;
  workspaceId: string;
  workspaceRoot: string;
  workSessionId: string;
  verdict: AcceptanceVerdict;
  summary: string;
  source?: string;
  checks?: string[];
  issues?: string[];
  evidence?: string[];
  nextSteps?: string[];
  actualRoute?: "direct" | "delegated";
  commitMessage?: string;
  autoCommitAccepted: boolean;
}

export interface FinishWorkflowTaskResult {
  run: WorkflowRun;
  verdict: AcceptanceVerdict;
  changedFiles: string[];
  reportPath: string;
  commit?: AcceptedCommitPreview;
  taskCompleted: boolean;
}

export async function ensureWorkflowRun(input: {
  stateDir: string;
  session: WorkSession;
  baseline?: WorkspaceChangeSnapshot;
  actualRoute?: "direct" | "delegated";
}): Promise<WorkflowRun> {
  const store = new WorkflowRunStore(input.stateDir);
  try {
    const existing = store.getByWorkSession(input.session.id);
    if (existing) {
      if (input.actualRoute && existing.actualRoute !== input.actualRoute) {
        return store.setActualRoute(existing.id, input.actualRoute);
      }
      return existing;
    }
    const baseline = input.baseline ?? await snapshotWorkspaceChanges(
      input.session.workspaceRoot,
    ).catch(() => new Map<string, string>());
    return store.createOrResume({
      taskId: input.session.taskId,
      workSessionId: input.session.id,
      workspaceId: input.session.workspaceId,
      workspaceRoot: input.session.workspaceRoot,
      requestedRoute: input.session.implementationRoute,
      actualRoute: input.actualRoute,
      baseline,
    });
  } finally {
    store.close();
  }
}

export async function finishWorkflowTask(
  input: FinishWorkflowTaskInput,
): Promise<FinishWorkflowTaskResult> {
  const control = new WorkflowControlPlane(input.stateDir);
  const store = new WorkflowRunStore(input.stateDir);
  try {
    const session = control.authorizeWorkspaceWrite(
      input.workspaceId,
      input.workSessionId,
      "commit",
    );
    if (!session) throw new Error("An active Writer Session is required to finish a Task.");
    let run = store.getByWorkSession(input.workSessionId);
    if (!run) {
      throw new WorkflowError({
        code: "WORKFLOW_BASELINE_MISSING",
        message: "No Workflow Run baseline exists for this Writer Session. Re-open or resume the Task before finishing it.",
        retryable: false,
        recoveryAction: "REOPEN_WORKSPACE",
      });
    }
    if (run.workspaceRoot !== input.workspaceRoot) {
      throw new Error("Workflow Run does not belong to the opened Workspace root.");
    }
    if (input.actualRoute && run.actualRoute !== input.actualRoute) {
      run = store.setActualRoute(run.id, input.actualRoute);
    }
    run = store.transition(run.id, "accepting", {
      payload: { requestedVerdict: input.verdict },
    });

    const finalChanges = await snapshotWorkspaceChanges(input.workspaceRoot);
    const changedFiles = changedFilesSince(run.baseline, finalChanges);
    let verdict = input.verdict;
    const issues = [...(input.issues ?? [])];
    if (verdict === "PASS" && changedFiles.length === 0) {
      verdict = "FAIL";
      issues.push("No workspace changes were attributable to this Workflow Run.");
    }

    let reportPath: string;
    try {
      const report = await createAcceptanceReport({
        workspaceRoot: input.workspaceRoot,
        source: input.source,
        allowMissingSource: true,
        includeReportInAcceptedFiles: verdict === "PASS",
        verdict,
        summary: input.summary,
        acceptedFiles: verdict === "PASS" ? changedFiles : [],
        checks: input.checks ?? [],
        issues,
        evidence: input.evidence ?? [],
        nextSteps: input.nextSteps ?? (
          verdict === "PASS"
            ? ["Commit the accepted files and close the Task."]
            : ["Repair the acceptance findings before finishing the Task again."]
        ),
      });
      if (report.needsSourceSelection) {
        throw new Error(report.message);
      }
      reportPath = report.relativePath;
    } catch (error) {
      store.transition(run.id, "failed", {
        payload: { stage: "acceptance_report", error: errorMessage(error) },
      });
      throw new WorkflowError({
        code: "ACCEPTANCE_FAILED",
        message: `Acceptance report failed: ${errorMessage(error)}`,
        retryable: false,
        recoveryAction: "REVIEW_ACCEPTANCE",
        details: { changedFiles },
      }, error instanceof Error ? { cause: error } : undefined);
    }

    if (verdict !== "PASS") {
      const failed = store.transition(run.id, "failed", {
        acceptancePath: reportPath,
        payload: { verdict, changedFiles, issues },
      });
      control.checkpointSession(
        input.workSessionId,
        {
          completed: changedFiles,
          blockers: issues,
          nextStep: "Repair the acceptance findings and call finish_task again.",
        },
        verdict === "NEEDS_FIX" ? "acceptance_needs_fix" : "acceptance_failed",
      );
      return {
        run: failed,
        verdict,
        changedFiles,
        reportPath,
        taskCompleted: false,
      };
    }

    run = store.transition(run.id, "accepted", {
      acceptancePath: reportPath,
      payload: { verdict, changedFiles },
    });
    const acceptedFiles = [...changedFiles, reportPath];
    let commit: AcceptedCommitPreview;
    try {
      commit = await commitAcceptedTask({
        workspaceRoot: input.workspaceRoot,
        acceptance: reportPath,
        files: acceptedFiles,
        message: input.commitMessage ?? defaultCommitMessage(run),
        confirm: input.autoCommitAccepted,
      });
    } catch (error) {
      store.transition(run.id, "failed", {
        acceptancePath: reportPath,
        payload: { stage: "commit", error: errorMessage(error), changedFiles },
      });
      control.checkpointSession(
        input.workSessionId,
        {
          completed: changedFiles,
          blockers: [`Accepted commit failed: ${errorMessage(error)}`],
          nextStep: "Resolve the commit failure and call finish_task again.",
        },
        "accepted_commit_failed",
      );
      throw new WorkflowError({
        code: "COMMIT_FAILED",
        message: `Accepted commit failed: ${errorMessage(error)}`,
        retryable: false,
        recoveryAction: "MANUAL_REVIEW",
        details: { reportPath, changedFiles },
      }, error instanceof Error ? { cause: error } : undefined);
    }

    if (!commit.committed) {
      control.checkpointSession(
        input.workSessionId,
        {
          completed: changedFiles,
          nextStep: "Approve the accepted commit before closing the Task.",
        },
        "acceptance_passed",
      );
      return {
        run,
        verdict,
        changedFiles,
        reportPath,
        commit,
        taskCompleted: false,
      };
    }

    control.completeTaskAfterCommit(input.workSessionId, commit.files);
    const committed = store.transition(run.id, "committed", {
      acceptancePath: reportPath,
      commitSha: commit.commit,
      payload: { files: commit.files, commit: commit.commit },
    });
    return {
      run: committed,
      verdict,
      changedFiles,
      reportPath,
      commit,
      taskCompleted: true,
    };
  } finally {
    store.close();
    control.close();
  }
}

function defaultCommitMessage(run: WorkflowRun): string {
  return `chore: accept workflow task ${run.taskId.replace(/^task_/, "").slice(0, 12)}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
