import type { ResolvedHarness } from "@devintern/agent-harness";
import type { PrFailureCode } from "../code-host/shared";
import { RUN_ORIGIN_ENV } from "../observability/analytics";
import type { HeldLocks } from "../task/ticket-lock";
import type { ManualWorkspaceRun } from "../workspace/manual-run";
import type { TaskTrackerClient } from "../trackers/client";
import type { ProgramOptions } from "./program";

/** A task actively being processed, so signal/error paths can leave feedback. */
export interface ActiveTaskContext {
  taskKey: string;
  tracker: TaskTrackerClient;
  projectKey: string;
  /** Ticket title, for linking a pull request found after a failure. */
  summary?: string;
  movedToInProgress: boolean;
  /**
   * Verification found requirements that belong outside this repository, so a
   * delivered run does not resolve the task (a markdown task is not marked Done).
   */
  hasRemainingWork?: boolean;
  /**
   * Status a deferred run (usage limit, agent CLI that could not start) hands
   * the ticket back to. Markdown files record the status they had before the
   * In Progress transition (e.g. `todo`) here and leave `movedToInProgress`
   * false, so a failed (not deferred) markdown run stays In Progress.
   */
  restoreStatus?: string;
  /**
   * Set when this run attempted a PR on a supported code host and it failed
   * (5xx, rate limit, expired token). The worker then leaves the ticket
   * unmarked so the next poll retries delivery.
   */
  prCreationFailure?: string;
  /**
   * Set whenever this run pushed its branch but the requested PR could not be
   * created on a supported code host, permanent or retryable. The pipeline
   * records such a run as `failed` instead of `succeeded`.
   */
  prDeliveryFailure?: PrDeliveryFailure;
  /**
   * Set when the run's stacked base closed without merging (or could not be
   * followed) mid-run: the actionable reason the run escalates with.
   */
  stackBlocked?: string;
  /**
   * Set when delivery accepted a run with nothing to commit because the agent
   * reported `status=noop`: the `noop: …` outcome reason the run is recorded
   * with.
   */
  noopDeliveryReason?: string;
  /**
   * Set when the delivery pipeline halted after the agent finished (verify,
   * repair, or a plugin step): the halt reason. Kept in memory so the run
   * escalates even when the incomplete-summary file cannot be written.
   */
  deliveryHalt?: string;
  /** The ticket is marked confidential (`task/confidential.ts`). */
  confidential?: boolean;
  /** Branch the task branch is cut from, once resolved. */
  targetBranch?: string;
}

/** A PR that was requested after a successful push but could not be created. */
export interface PrDeliveryFailure {
  message: string;
  /** Auth, not found, validation, or missing config: a re-run cannot fix it. */
  permanent: boolean;
  /** Structured cause when known, e.g. `github_not_configured`. */
  failureCode?: PrFailureCode;
}

/**
 * Mutable state shared across one CLI run. Extracted from the entrypoint so
 * command and pipeline modules can share options, the resolved agent, the
 * single-instance lock, and the in-flight task without importing `index.ts`.
 */
export const runContext = {
  options: undefined as unknown as ProgramOptions,
  resolvedAgent: undefined as unknown as ResolvedHarness,
  autoReviewIterationCap: undefined as number | undefined,
  /** Checkout and per-ticket locks, released together on exit. */
  lockManager: null as HeldLocks | null,
  /** Workspace repo this manual run resolved from the checkout's `origin`. */
  manualWorkspace: null as ManualWorkspaceRun | null,
  activeTaskContext: null as ActiveTaskContext | null,
};

/** Whether this process was spawned by the worker/scheduler rather than a person. */
export function isWorkerTaskProcess(): boolean {
  const origin = process.env[RUN_ORIGIN_ENV];
  return (
    origin === "worker" ||
    origin === "error_monitor" ||
    origin === "scheduled" ||
    origin === "estimate" ||
    origin === "manual" ||
    origin === "local"
  );
}
