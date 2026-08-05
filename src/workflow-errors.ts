export type WorkflowErrorCode =
  | "QUOTA_BLOCKED"
  | "QUOTA_UNAVAILABLE"
  | "WRITER_REQUIRED"
  | "WRITER_LEASE_EXPIRED"
  | "WORKFLOW_BASELINE_MISSING"
  | "ACCEPTANCE_FAILED"
  | "COMMIT_FAILED"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_EXECUTION_FAILED"
  | "AGENT_CALL_LIMIT"
  | "RESULT_TOO_LARGE"
  | "DATABASE_BUSY"
  | "CONNECTION_RESET"
  | "PROCESS_INTERRUPTED"
  | "AUTHORIZATION_FAILED"
  | "SCOPE_CONFLICT"
  | "UNKNOWN";

export type WorkflowRecoveryAction =
  | "RETRY"
  | "RESUME_TASK"
  | "WAIT_FOR_QUOTA"
  | "SPLIT_TASK"
  | "REOPEN_WORKSPACE"
  | "REVIEW_ACCEPTANCE"
  | "FIX_AUTHORIZATION"
  | "RECONCILE_SCOPE"
  | "MANUAL_REVIEW";

export interface StructuredWorkflowError {
  code: WorkflowErrorCode;
  message: string;
  retryable: boolean;
  recoveryAction: WorkflowRecoveryAction;
  details?: Record<string, unknown>;
}

export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode;
  readonly retryable: boolean;
  readonly recoveryAction: WorkflowRecoveryAction;
  readonly details?: Record<string, unknown>;

  constructor(input: StructuredWorkflowError, options?: ErrorOptions) {
    super(input.message, options);
    this.name = "WorkflowError";
    this.code = input.code;
    this.retryable = input.retryable;
    this.recoveryAction = input.recoveryAction;
    this.details = input.details;
  }

  toJSON(): StructuredWorkflowError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      recoveryAction: this.recoveryAction,
      details: this.details,
    };
  }
}

export function classifyWorkflowError(error: unknown): WorkflowError {
  if (error instanceof WorkflowError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error : undefined;
  const classified = classifyMessage(message);
  return new WorkflowError(classified, cause ? { cause } : undefined);
}

export async function withAutomaticRecovery<T>(
  operation: () => Promise<T>,
  input: {
    maxRetries?: number;
    delayMs?: number;
    onRetry?: (error: StructuredWorkflowError, attempt: number) => void | Promise<void>;
  } = {},
): Promise<{ value: T; attempts: number; recoveries: StructuredWorkflowError[] }> {
  const maxRetries = input.maxRetries ?? 1;
  const recoveries: StructuredWorkflowError[] = [];
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return { value: await operation(), attempts: attempt, recoveries };
    } catch (error) {
      const classified = classifyWorkflowError(error);
      if (!classified.retryable || attempt > maxRetries) throw classified;
      recoveries.push(classified.toJSON());
      await input.onRetry?.(classified.toJSON(), attempt);
      if ((input.delayMs ?? 100) > 0) {
        await new Promise((resolve) => setTimeout(resolve, input.delayMs ?? 100));
      }
    }
  }
}

export function formatStructuredWorkflowError(error: unknown): string {
  const structured = classifyWorkflowError(error).toJSON();
  return [
    `[${structured.code}] ${structured.message}`,
    `Retryable: ${structured.retryable}`,
    `Recovery: ${structured.recoveryAction}`,
  ].join("\n");
}

function classifyMessage(message: string): StructuredWorkflowError {
  const lower = message.toLowerCase();
  if (/quota|rate limit/.test(lower)) {
    const unavailable = /unavailable|could not be read|timed out|exited/.test(lower);
    return {
      code: unavailable ? "QUOTA_UNAVAILABLE" : "QUOTA_BLOCKED",
      message,
      retryable: false,
      recoveryAction: unavailable ? "MANUAL_REVIEW" : "WAIT_FOR_QUOTA",
    };
  }
  if (/writer lease expired|lease expired/.test(lower)) {
    return {
      code: "WRITER_LEASE_EXPIRED",
      message,
      retryable: false,
      recoveryAction: "RESUME_TASK",
    };
  }
  if (/active writer session|active workflow writer|required.*writer|writer session is required/.test(lower)) {
    return {
      code: "WRITER_REQUIRED",
      message,
      retryable: false,
      recoveryAction: "RESUME_TASK",
    };
  }
  if (/no workflow run baseline|baseline exists/.test(lower)) {
    return {
      code: "WORKFLOW_BASELINE_MISSING",
      message,
      retryable: false,
      recoveryAction: "REOPEN_WORKSPACE",
    };
  }
  if (/acceptance.*fail|needs.fix|acceptance findings/.test(lower)) {
    return {
      code: "ACCEPTANCE_FAILED",
      message,
      retryable: false,
      recoveryAction: "REVIEW_ACCEPTANCE",
    };
  }
  if (/commit failed|accepted commit|refusing to commit|staged files/.test(lower)) {
    return {
      code: "COMMIT_FAILED",
      message,
      retryable: false,
      recoveryAction: "MANUAL_REVIEW",
    };
  }
  if (/sql.*busy|database is locked|database busy/.test(lower)) {
    return {
      code: "DATABASE_BUSY",
      message,
      retryable: true,
      recoveryAction: "RETRY",
    };
  }
  if (/econnreset|connection reset|socket hang up|broken pipe/.test(lower)) {
    return {
      code: "CONNECTION_RESET",
      message,
      retryable: true,
      recoveryAction: "RETRY",
    };
  }
  if (/interrupted|stale starting|process exited before|temporar(?:y|ily)|timeout|timed out/.test(lower)) {
    return {
      code: "PROCESS_INTERRUPTED",
      message,
      retryable: true,
      recoveryAction: "RETRY",
    };
  }
  if (/provider.*unavailable|cannot enforce|not found/.test(lower)) {
    return {
      code: "PROVIDER_UNAVAILABLE",
      message,
      retryable: false,
      recoveryAction: "MANUAL_REVIEW",
    };
  }
  if (/result.*too large|result.*exceeds|response.*exceeds/.test(lower)) {
    return {
      code: "RESULT_TOO_LARGE",
      message,
      retryable: false,
      recoveryAction: "SPLIT_TASK",
    };
  }
  if (/agent.call.*limit|reached.*agent calls/.test(lower)) {
    return {
      code: "AGENT_CALL_LIMIT",
      message,
      retryable: false,
      recoveryAction: "SPLIT_TASK",
    };
  }
  if (/provider.*execution failed|agent execution failed/.test(lower)) {
    return {
      code: "PROVIDER_EXECUTION_FAILED",
      message,
      retryable: false,
      recoveryAction: "MANUAL_REVIEW",
    };
  }
  if (/oauth|authorization|unauthorized|forbidden|permission denied|access denied/.test(lower)) {
    return {
      code: "AUTHORIZATION_FAILED",
      message,
      retryable: false,
      recoveryAction: "FIX_AUTHORIZATION",
    };
  }
  if (/scope|outside workspace|another work session owns|revision conflict|requires delegated implementation|requires direct implementation|dynamic workflow/.test(lower)) {
    return {
      code: "SCOPE_CONFLICT",
      message,
      retryable: false,
      recoveryAction: "RECONCILE_SCOPE",
    };
  }
  return {
    code: "UNKNOWN",
    message,
    retryable: false,
    recoveryAction: "MANUAL_REVIEW",
  };
}
