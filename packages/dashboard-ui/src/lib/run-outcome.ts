/**
 * Wording for what a run came to: a non-successful run's outcome class, failing
 * stage, cause, and work status, and what a succeeded run delivered (see `RunOutcomeClass` in `api.ts`).
 */

import type { RunOutcomeClass, RunRecord } from "@/lib/api";

export const OUTCOME_CLASSES: readonly RunOutcomeClass[] = [
  "internal",
  "environment",
  "agent",
  "review_hold",
];

export interface OutcomeClassMeta {
  /** Short badge label. */
  label: string;
  /** One line for the run-detail banner: what it means and what to do. */
  description: string;
}

export const OUTCOME_CLASS_META: Record<RunOutcomeClass, OutcomeClassMeta> = {
  review_hold: {
    label: "Waiting on review",
    description:
      "A review or auto-merge rule wants a human to approve this. Nothing is broken: review the PR and merge or close it.",
  },
  agent: {
    label: "Agent stopped",
    description:
      "The agent could not complete the task. Clarify the ticket or fix the blocker, then retry.",
  },
  internal: {
    label: "DevIntern problem",
    description:
      "A DevIntern step failed, not the agent's work. Retry the run; if it keeps failing, report the problem.",
  },
  environment: {
    label: "Environment",
    description:
      "Credentials, network, a rate limit, or a missing tool stopped the run. Fix the setup, then retry.",
  },
};

/** `verify: remote branch … not found`, falling back to the outcome reason. */
export function runCause(
  run: Pick<RunRecord, "failureStage" | "failureCause" | "outcomeReason">,
): string | undefined {
  if (run.failureCause) {
    return run.failureStage ? `${run.failureStage}: ${run.failureCause}` : run.failureCause;
  }
  return run.outcomeReason;
}

/** Whether a run finished in a way that has an outcome class to show. */
export function isUnsuccessfulRun(run: Pick<RunRecord, "status">): boolean {
  return run.status === "failed" || run.status === "escalated" || run.status === "abandoned";
}

/** One sentence for where the work went, or undefined when unknown. */
export function workStatusText(run: Pick<RunRecord, "workStatus" | "workRef">): string | undefined {
  switch (run.workStatus) {
    case "saved":
      return run.workRef ? `Work saved on branch ${run.workRef}` : "Work saved to its branch";
    case "kept":
      return run.workRef ? `Work kept in worktree ${run.workRef}` : "Work kept in its worktree";
    case "discarded":
      return "Work discarded";
    case "none":
      return "No unsaved work";
    default:
      return undefined;
  }
}

/**
 * Web URL of a saved branch, when the run's host can be told: from a GitHub
 * PR URL, or a GitHub `owner/repo` slug. Workspace repo names (no slash)
 * have no known host, so the branch shows as text.
 */
export function runBranchHref(
  run: Pick<RunRecord, "prUrl" | "repo">,
  branch: string,
): string | undefined {
  const fromPr = run.prUrl?.match(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/pull\/\d+/);
  const base =
    fromPr?.[1] ??
    (run.repo && /^[\w.-]+\/[\w.-]+$/.test(run.repo)
      ? `https://github.com/${run.repo}`
      : undefined);
  return base ? `${base}/tree/${branch.split("/").map(encodeURIComponent).join("/")}` : undefined;
}

/**
 * What a succeeded run's `outcome_reason` says about the delivered work. The
 * server records the agent's outcome marker under stable prefixes (see
 * `outcomeRunDisposition` in `packages/code`):
 *
 * - `partial: pre-existing on base: …`: the task is done; a check also fails
 *   on the base commit, so it is a known issue this change did not cause.
 * - `partial: …`: only part of the goal was met; work is left undone.
 * - `noop: …`: nothing needed to change.
 */
export type SucceededOutcome =
  | { kind: "known_issue"; detail: string }
  | { kind: "partial"; detail: string }
  | { kind: "noop"; detail: string };

const KNOWN_ISSUE_PREFIX = /^partial:\s*pre-existing on base\s*:\s*/i;
const PARTIAL_PREFIX = /^partial:\s*/i;
const NOOP_PREFIX = /^noop:\s*/i;

/** Upper-case the first letter so a reason reads as a sentence. */
function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Classify a succeeded run's outcome reason, or undefined when it has none of the known prefixes. */
export function succeededOutcome(
  run: Pick<RunRecord, "status" | "outcomeReason">,
): SucceededOutcome | undefined {
  if (run.status !== "succeeded" || !run.outcomeReason) return undefined;
  const reason = run.outcomeReason.trim();
  const known = reason.match(KNOWN_ISSUE_PREFIX);
  if (known) {
    return {
      kind: "known_issue",
      detail: sentence(reason.slice(known[0].length).trim() || "a check also fails on the base"),
    };
  }
  const partial = reason.match(PARTIAL_PREFIX);
  if (partial) {
    return {
      kind: "partial",
      detail: sentence(reason.slice(partial[0].length).trim() || "some of the task is not done"),
    };
  }
  const noop = reason.match(NOOP_PREFIX);
  if (noop) {
    return {
      kind: "noop",
      detail: sentence(reason.slice(noop[0].length).trim() || "nothing needed to change"),
    };
  }
  return undefined;
}

/** Label for the secondary line of a run that is done but has a known unrelated issue. */
export const KNOWN_ISSUE_LABEL = "Known issue not caused by this change";

/** Label leading the headline of a run that only partly met its goal. */
export const PARTIAL_LABEL = "Partly done";

/**
 * A run's outcome reason as users should read it: a succeeded run's recorded
 * prefix (`partial: pre-existing on base:`, `partial:`, `noop:`) becomes plain
 * words; any other reason passes through unchanged.
 */
export function outcomeReasonText(
  run: Pick<RunRecord, "status" | "outcomeReason">,
): string | undefined {
  const outcome = succeededOutcome(run);
  switch (outcome?.kind) {
    case "known_issue":
      return `${KNOWN_ISSUE_LABEL}: ${outcome.detail}`;
    case "partial":
      return `${PARTIAL_LABEL}: ${outcome.detail}`;
    case "noop":
      return `${NOOP_LABEL}: ${outcome.detail}`;
    default:
      return run.outcomeReason;
  }
}

/** Label leading the headline of a run that found nothing to change. */
export const NOOP_LABEL = "Nothing to change";

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * What a succeeded run delivered besides a PR ("Started 2 tasks, 1 suggestion"),
 * or undefined when it delivered nothing. A trial publishes nothing, so it has none.
 */
function deliveredText(run: Pick<RunRecord, "status" | "trial" | "delivered">): string | undefined {
  if (run.status !== "succeeded" || run.trial || !run.delivered) return undefined;
  const { tasks = 0, tickets = 0, suggestions = 0 } = run.delivered;
  const text = [
    tasks > 0 && `started ${counted(tasks, "task")}`,
    tickets > 0 && `filed ${counted(tickets, "ticket")}`,
    suggestions > 0 && counted(suggestions, "suggestion"),
  ]
    .filter(Boolean)
    .join(", ");
  return text ? sentence(text) : undefined;
}

/**
 * A run's result in one line for run lists. A succeeded run says what it
 * delivered, else its outcome reason; "Partly done" always comes first. Any
 * other run shows its outcome reason.
 */
export function runResultText(
  run: Pick<RunRecord, "status" | "outcomeReason" | "trial" | "delivered">,
): string | undefined {
  const reason = outcomeReasonText(run);
  const delivered = deliveredText(run);
  if (!delivered) return reason;
  return succeededOutcome(run)?.kind === "partial" ? `${reason} · ${delivered}` : delivered;
}
