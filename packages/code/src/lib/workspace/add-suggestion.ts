/**
 * `worker add --suggestion <id>`: link the new task to the open run suggestion
 * it covers. The same rules as the dashboard's Delegate
 * (`observability/dashboard-run-suggestions.ts`): refuse before enqueueing,
 * mark `delegated` after.
 */

import { parseSuggestionId } from "../agent/run-suggestions";
import type { CommandFailure } from "../cli/command-failure";
import { listSuggestionsStep } from "../cli/error-codes";
import type { ErrorCode, StepContext } from "../cli/error-codes";
import {
  delegationConflict,
  isRetryOfDelegation,
  markDelegatedSuggestion,
} from "../observability/dashboard-run-suggestions";
import type { InjectedTaskStore } from "../state/injected-tasks";

/** `delegationConflict` statuses as stable CLI error codes. */
const CONFLICT_CODES: Readonly<Record<number, ErrorCode>> = {
  400: "invalid_arguments",
  404: "not_found",
  409: "conflict",
};

/**
 * Why the suggestion cannot be delegated by this call; null when it can,
 * including a retry of the delegation that is still active.
 *
 * @param dbPath - Run-history database holding the suggestion
 */
export function checkAddSuggestion(
  dbPath: string,
  store: Pick<InjectedTaskStore, "findActiveByIdempotencyKey">,
  add: { suggestion: string; idempotencyKey?: string },
  steps: StepContext,
): CommandFailure | null {
  const runId = parseSuggestionId(add.suggestion);
  if (runId === undefined) return null;
  if (
    add.idempotencyKey !== undefined &&
    isRetryOfDelegation(dbPath, store, runId, add.suggestion, add.idempotencyKey)
  ) {
    return null;
  }
  const conflict = delegationConflict(dbPath, runId, add.suggestion);
  if (!conflict) return null;
  return {
    code: CONFLICT_CODES[conflict.status] ?? "unexpected_error",
    message: (conflict.body as { error: string }).error,
    hints: ["   No task was enqueued."],
    nextSteps: [listSuggestionsStep(steps)],
  };
}

/** Mark the suggestion delegated as the task that now exists; problems only warn. */
export function markAddSuggestion(
  dbPath: string,
  ref: { suggestion: string; taskKey: string; actor: string },
  warn: (message: string) => void,
): void {
  const runId = parseSuggestionId(ref.suggestion);
  if (runId === undefined) return;
  const marked = markDelegatedSuggestion(
    dbPath,
    { runId, suggestionId: ref.suggestion, taskKey: ref.taskKey, actor: ref.actor },
    warn,
  );
  if (marked && marked.taskKey !== ref.taskKey) {
    warn(
      `⚠️  Suggestion ${ref.suggestion} was delegated meanwhile as ${marked.taskKey}; ` +
        `${ref.taskKey} is not linked to it.`,
    );
  }
}
