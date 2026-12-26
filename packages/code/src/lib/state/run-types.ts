/**
 * Run record domain types.
 *
 * The shapes a run and its stages take once read from (or written to) the
 * `runs` / `run_stages` tables: origins, statuses, stage names, the metadata a
 * run starts with, and the list filter. Shared by `RunStore` (`run-store.ts`)
 * and the ambient recorder (`run-recorder.ts`), which re-exports them.
 */
import type { RunModelRouting } from "../agent/model-routing";
import type { RunFailure, RunOutcomeClass, RunWork, RunWorkStatus } from "./run-outcome";

/** How to find the one run created by a job subprocess that just closed. */
export interface DeadRunSelector {
  /** Exact run id, when the worker created the run before spawning the child. */
  runId?: number;
  /** Queue execution that created the run (unique per worker claim). */
  queueClaim?: string;
  /** Task key for task, automation, and local runs. */
  taskKey?: string;
  /** PR coordinates for review, conflict, CI-fix, and auto-merge runs; also narrows `automationId`. */
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  /** Scheduled/manual automation id for automation runs. */
  automationId?: string;
  /** Earliest run start accepted (the spawn time of this child attempt). */
  spawnedAt?: number;
  /** Latest run start accepted (the child close time). */
  closedAt?: number;
}

/** Options shared by the orphan reap entry points. */
export interface ReapOrphanedRunsOptions {
  /**
   * Evaluate the run-finish notification rules for each reaped run (default
   * true). Recovery passes false and evaluates the rules itself once it knows
   * which runs will be resumed, so an interrupted-and-continuing run does not
   * raise a false "will not be retried automatically" alarm.
   */
  notify?: boolean;
  /** Retry ceiling for follow-up events; defaults to `WEBHOOK_MAX_RETRIES`. */
  maxRetries?: number;
  /** Clock override for the sweep and follow-up settlement (tests). */
  now?: number;
}

export type RunOrigin =
  | "task"
  | "error_monitor"
  | "pr_mention"
  | "ci_fix"
  | "conflict_resolution"
  | "auto_merge"
  | "scheduled"
  | "estimate"
  | "manual"
  | "local";

export type RunStatus =
  | "in_progress"
  | "succeeded"
  | "failed"
  | "deferred" // usage limit: will be retried, not a failure
  | "escalated" // handed back to a human
  | "abandoned"; // stopped without implementation (e.g. failed feasibility)

export type RunStage =
  | "feasibility"
  | "implementation"
  | "verify"
  | "auto_review"
  | "change_request"
  | "delivery"
  | "outcome"
  // Optional automatic DevIntern defect report for a failed run.
  | "defect_report";

export type StageStatus =
  | "succeeded"
  | "failed"
  | "skipped"
  // Outcome stages carry the run's terminal status so an escalated or
  // deferred run is not rendered as a plain failure.
  | "deferred"
  | "escalated"
  | "abandoned";

export interface RunMeta {
  origin: RunOrigin;
  /** Unique queue execution that created this run, when applicable. */
  queueClaim?: string;
  taskKey?: string; // null for pr_mention runs
  tracker?: string;
  /** Workspace team that acquired this task, when multi-team mode is active. */
  team?: string;
  harness?: string;
  branch?: string;
  repo?: string;
  prNumber?: number;
  /** Web URL of the PR this run references (known at start for PR-affected origins). */
  prUrl?: string;
  automationId?: string;
  /** Tracker-assigned key of the originating ticket (same as `taskKey`). */
  ticketKey?: string;
  /** Web URL of the originating ticket (derived from tracker config + key). */
  ticketUrl?: string;
  /** Explicit attempt for non-task durable events. */
  attempt?: number;
  /** Dashboard page chat a feedback request came from (`pr_mention` runs). */
  dashboardChatId?: string;
  /** Proposal (a `propose_pr_feedback` card) a feedback request was applied from. */
  dashboardProposalId?: string;
  /** Dashboard caller who applied that proposal. */
  dashboardActor?: string;
  /** Process that will own the run (defaults to this process). */
  ownerPid?: number;
  /** Start time of the owning process, to detect a recycled pid. */
  ownerStartedAt?: number;
  /**
   * An automation trial: it published nothing, so it counts in no delivery or
   * automation statistic. Absent on every other run.
   */
  trial?: true;
  /** Cron expression or interval the tried automation has, or would be added with. */
  trialSchedule?: string;
}

/** A push of a run's work branch. */
export interface RunPush {
  branch: string;
  /** Commit the push would leave the remote branch at. */
  sha: string;
  /** Commit the remote branch was at before the run pushed anything, when known. */
  before?: string;
  /** Whether git reported the push as done; unset while it could still go either way. */
  confirmed?: boolean;
}

export interface RunRecord extends RunMeta {
  id: number;
  /** 1-based attempt number for the task (null-ish for pr_mention runs). */
  attempt?: number;
  prUrl?: string;
  status: RunStatus;
  outcomeReason?: string;
  startedAt: number;
  finishedAt?: number;
  /** Markdown snapshot of the ticket description captured at run start. */
  taskDescription?: string;
  /**
   * Set by the interrupted child once it has delivered its clean-stop
   * interruption feedback (posted, or deliberately skipped under
   * `--skip-comments`). Orphan recovery treats this positive marker as
   * evidence that no duplicate crash comment is needed.
   */
  cleanStop?: boolean;
  /**
   * Why the run's requested PR/MR creation failed, when it did. Positive
   * evidence that a `succeeded` run left a branch the PR step meant to open a
   * PR from; a run that never requested a PR leaves this unset. Set for any
   * failure, permanent or retryable: a `succeeded` run with this set did not
   * deliver its work to the default branch, even though it has no PR.
   */
  prFailure?: string;
  /**
   * The run's latest push of its work branch, recorded before the push starts
   * so a process killed mid-push still leaves evidence that it may have landed.
   */
  push?: RunPush;
  /** Explicit current/last step; never inferred from completed stage records. */
  step?: string;
  stepStartedAt?: number;
  stepActive?: boolean;
  /** Whose problem a non-successful run was; unset for successes and unclassified runs. */
  outcomeClass?: RunOutcomeClass;
  /** Stage or step that failed (`verify`, `publish`, …), when known. */
  failureStage?: string;
  /** Redacted one-line cause recorded with the failing stage. */
  failureCause?: string;
  /** Where the run's unfinished work went, when preservation ran. */
  workStatus?: RunWorkStatus;
  /** Branch (`saved`) or worktree path (`kept`). */
  workRef?: string;
  /**
   * Rule that chose the implementation model; absent when none did. This is the
   * choice, not proof of who wrote the code: a run resumed after a failover
   * keeps it although another harness may have implemented the task. Attribute
   * results by the task's last `implement` row in `run_agent_usage`.
   */
  modelRouting?: RunModelRouting;
  /** Process that owns (or owned) this in-progress run; null on legacy rows. */
  ownerPid?: number;
  /** That process's start time, to detect a recycled pid. */
  ownerStartedAt?: number;
}

/** Classification and work status written with a run's terminal status. */
export interface RunOutcomeDetail {
  failure?: RunFailure;
  work?: RunWork;
}

export interface RunStageRecord {
  id: number;
  runId: number;
  stage: RunStage;
  status: StageStatus;
  summary?: string;
  detail?: string; // JSON blob
  createdAt: number;
  /** When the stage's work began; absent on records written before it was captured. */
  startedAt?: number;
}

export interface RunFilter {
  taskKey?: string;
  status?: RunStatus;
  origin?: RunOrigin;
  automationId?: string;
  outcomeClass?: RunOutcomeClass;
  /** Only automation trials, or only other runs. */
  trial?: boolean;
  /** Runs started from this dashboard proposal. */
  proposalId?: string;
  /**
   * Case-insensitive substring of the task key, ticket key, title, repository,
   * automation id, or branch; or an exact PR number (`1222` or `#1222`).
   */
  search?: string;
}
