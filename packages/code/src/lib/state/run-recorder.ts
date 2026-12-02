/**
 * Run Records
 *
 * Structured, queryable record of how each ticket (or PR mention) was
 * handled, persisted in the shared workspace `queue.db`. One `runs`
 * row per attempt; one `run_stages` row per pipeline stage. Captured from
 * day one because run history cannot be backfilled — today's artifacts are
 * loose files under the output directory.
 *
 * The module-level `beginRun`/`recordRunStage`/`endRun` helpers instrument
 * the (strictly sequential) task pipeline. Every call is best-effort:
 * recording must never fail or slow a run.
 */
import { redactText } from "@devintern/utils";
import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync } from "fs";
import { dirname, join } from "path";
import { computeRunActivity, hostTimeZone } from "./run-activity";
import type { RunActivity } from "./run-activity";
import { median, weekStartIso } from "./run-stats-math";
import { configureSqliteConnection } from "./sqlite";
import { cancelRunForTask } from "./run-cancel";
import { initRunsSchema } from "./run-schema";
import { listShippedRunCandidates } from "./run-shipped";
import type { ShippedRunCandidates } from "./run-shipped";
import { appendStageRow, replaceStageRows } from "./run-stage-rows";
import { prepareQueueDbDirectory, resolveQueueDbPath } from "./webhook-queue";
import { runOutputsDir, runOutputsPath } from "../workspace/paths";
import {
  ingestRunOutputsFile,
  insertRunOutputs,
  listRunOutputs,
  RUN_ID_ENV,
  RUN_OUTPUTS_ENV,
} from "./run-outputs";
import type { RunOutputRecord, StoredRunOutput } from "./run-outputs";
import { notifyRunFinished } from "../notifications/run-rules";
import {
  notifyOrphanedBaseSyncExhausted,
  ORPHANED_FOLLOW_UP_REASON,
  settleOrphanedFollowUps,
} from "./orphaned-follow-ups";
import { isRunOutcomeClass, isRunWorkStatus } from "./run-outcome";
import type { RunFailure, RunOutcomeClass, RunWork, RunWorkStatus } from "./run-outcome";
import type { RunFinishRuleOptions } from "../notifications/run-rules";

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
}

/** Cap persisted ticket descriptions so a huge ticket cannot bloat the DB. */
const MAX_DESCRIPTION_LENGTH = 20_000;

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

export { MAX_DETAIL_LENGTH } from "./run-stage-rows";

export interface RunFilter {
  taskKey?: string;
  status?: RunStatus;
  origin?: RunOrigin;
  automationId?: string;
  outcomeClass?: RunOutcomeClass;
}

export interface RunStatsWeek {
  /** ISO date (Monday, UTC) of the week's start. */
  weekStart: string;
  count: number;
}

/** Terminal-status counts for one run origin. */
export type RunStatsOutcomeCounts = Record<TerminalRunStatus, number>;

/**
 * Run origin left out of the headline rates and the per-harness table. An
 * `auto_merge` run records the merge gate's verdict (escalated = PR left open
 * for a human), not agent quality; see `byOriginStatus.auto_merge`.
 */
export const STATS_EXCLUDED_ORIGIN: RunOrigin = "auto_merge";

export interface RunStatsHarness {
  harness: string;
  /** Runs of every origin except `auto_merge`. */
  runs: number;
  succeeded: number;
  failed: number;
  escalated: number;
  /** Median duration of succeeded runs, or null when none finished. */
  medianDurationMs: number | null;
}

export interface RunStats {
  totals: { runs: number; byStatus: Record<RunStatus, number> };
  /**
   * Fraction of terminal runs that succeeded, counting every origin except
   * `auto_merge` (gate verdicts, reported in `byOriginStatus.auto_merge`);
   * null when there are no such terminal runs.
   */
  successRate: number | null;
  /**
   * Fraction of terminal runs that escalated, counting every origin except
   * `auto_merge`; null when there are no such terminal runs.
   */
  escalationRate: number | null;
  /** Counts behind `successRate` and `escalationRate` (terminal, non-`auto_merge` runs). */
  rateBasis: { terminal: number; succeeded: number; escalated: number };
  runsPerWeek: RunStatsWeek[];
  /** Median duration of succeeded non-`auto_merge` runs with a PR; null when none. */
  medianDurationMs: number | null;
  byHarness: RunStatsHarness[];
  byOrigin: Record<RunOrigin, number>;
  /** Terminal-status counts per origin (all origins, including `auto_merge`). */
  byOriginStatus: Record<RunOrigin, RunStatsOutcomeCounts>;
  /** When runs happen: local weekday × hour buckets (starts and busy time) per origin. */
  activity: RunActivity<RunOrigin>;
}

/** Statuses that no longer change (excluded: in_progress and deferred-for-retry). */
const TERMINAL_STATUSES = ["succeeded", "failed", "escalated", "abandoned"] as const;
type TerminalRunStatus = (typeof TERMINAL_STATUSES)[number];

function isTerminalStatus(status: RunStatus): status is TerminalRunStatus {
  return (TERMINAL_STATUSES as readonly RunStatus[]).includes(status);
}

/**
 * SQLite-backed store for run records.
 */
export class RunStore {
  private db: Database;

  /**
   * Open (or create) the run-record tables in the queue database.
   *
   * @param dbPath - Database path (defaults to the shared queue DB)
   * @param options - `readonly` opens the DB without creating dirs/tables
   *                  (dashboard reads alongside a live worker; throws when
   *                  the file does not exist)
   */
  constructor(dbPath: string = resolveQueueDbPath(), options: { readonly?: boolean } = {}) {
    if (options.readonly) {
      this.db = new Database(dbPath, { readonly: true });
      configureSqliteConnection(this.db, { readonly: true });
      return;
    }

    prepareQueueDbDirectory(dbPath);

    this.db = new Database(dbPath);
    configureSqliteConnection(this.db);
    this.initializeSchema();
  }

  /** Create tables if they do not exist. */
  private initializeSchema(): void {
    initRunsSchema(this.db);
  }

  /** Store a run's outputs records (see `run-outputs.ts`); duplicates are ignored. */
  addRunOutputs(runId: number, records: readonly RunOutputRecord[]): number {
    return insertRunOutputs(this.db, runId, records);
  }

  /** Outputs records stored for a run, oldest first. */
  listRunOutputs(runId: number): StoredRunOutput[] {
    return listRunOutputs(this.db, runId);
  }

  /**
   * Insert a new run in `in_progress` state.
   *
   * @param meta - Run origin and metadata (task key is nullable for pr_mention)
   * @returns The new run id
   */
  createRun(meta: RunMeta): number {
    const attempt = meta.attempt ?? (meta.taskKey ? this.countRuns(meta.taskKey) + 1 : null);
    const result = this.db.run(
      `INSERT INTO runs (origin, task_key, tracker, team, harness, branch, repo, pr_number, pr_url,
       automation_id, ticket_key, ticket_url, queue_claim, status, started_at, attempt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?)`,
      [
        meta.origin,
        meta.taskKey ?? null,
        meta.tracker ?? null,
        meta.team ?? null,
        meta.harness ?? null,
        meta.branch ?? null,
        meta.repo ?? null,
        meta.prNumber ?? null,
        meta.prUrl ?? null,
        meta.automationId ?? null,
        meta.ticketKey ?? null,
        meta.ticketUrl ?? null,
        meta.queueClaim ?? null,
        Date.now(),
        attempt,
      ],
    );
    return Number(result.lastInsertRowid);
  }

  /** Record an actual step entry, including custom and repeated executions. */
  startStep(runId: number, step: string): number {
    const startedAt = Date.now();
    this.db.run(
      "UPDATE runs SET step = ?, step_started_at = ?, step_active = 1 WHERE id = ? AND status = 'in_progress'",
      [step, startedAt, runId],
    );
    return startedAt;
  }

  /** Keep the last step, but do not claim it is still executing after exit. */
  completeStep(runId: number, step: string, startedAt: number): void {
    this.db.run(
      "UPDATE runs SET step_active = 0 WHERE id = ? AND step = ? AND step_started_at = ?",
      [runId, step, startedAt],
    );
  }

  /** Number of recorded runs (attempts) for a task. */
  countRuns(taskKey: string): number {
    const row = this.db.query(`SELECT COUNT(*) AS n FROM runs WHERE task_key = ?`).get(taskKey) as {
      n: number;
    };
    return row.n;
  }

  /**
   * Append a stage record to a run.
   *
   * @param runId - Run id from {@link createRun}
   * @param stage - Pipeline stage name
   * @param status - Stage outcome
   * @param summary - One-line human-readable summary
   * @param detail - Structured detail (JSON-stringified), truncated if huge
   * @param startedAt - Epoch ms when the stage's work began, when known
   */
  addStage(
    runId: number,
    stage: RunStage,
    status: StageStatus,
    summary?: string,
    detail?: string,
    startedAt?: number,
  ): void {
    appendStageRow(this.db, runId, { stage, status, summary, detail, startedAt });
  }

  /**
   * Replace a run's stage row (all occurrences) with a single fresh record.
   *
   * Used when a stage is written early and a later phase learns a terminal
   * fact that contradicts it (for example, finalize writes the incomplete
   * summary after the implementation stage already recorded success). Replacing
   * instead of appending keeps the stage timeline and the latest-stage lookup
   * consistent: the corrected status is the only one a reader sees. The row
   * keeps the replaced row's start unless `startedAt` is given.
   *
   * @param runId - Run id
   * @param stage - Pipeline stage name
   * @param status - Corrected stage outcome
   * @param summary - One-line human-readable summary
   * @param detail - Structured detail (JSON-stringified), truncated if huge
   * @param startedAt - Epoch ms when the stage's work began, when known
   */
  replaceStage(
    runId: number,
    stage: RunStage,
    status: StageStatus,
    summary?: string,
    detail?: string,
    startedAt?: number,
  ): void {
    replaceStageRows(this.db, runId, { stage, status, summary, detail, startedAt });
  }

  /**
   * Attach the created PR to a run.
   *
   * @param runId - Run id
   * @param pr - Repo slug (used only when the run has no repo), PR number, and URL
   */
  setRunPr(runId: number, pr: { repo?: string; prNumber?: number; url?: string }): void {
    this.db.run(
      `UPDATE runs SET
         repo = COALESCE(repo, ?),
         pr_number = COALESCE(?, pr_number),
         pr_url = COALESCE(?, pr_url)
       WHERE id = ?`,
      [pr.repo ?? null, pr.prNumber ?? null, pr.url ?? null, runId],
    );
  }

  /**
   * Record that the run's PR/MR creation was attempted and failed (e.g. the
   * branch was pushed but PR creation failed).
   *
   * @param runId - Run id
   * @param message - Failure message (redacted before persisting)
   */
  setRunPrFailure(runId: number, message: string): void {
    this.db.run(`UPDATE runs SET pr_failure = ? WHERE id = ?`, [
      redactText(message).slice(0, 2_000),
      runId,
    ]);
  }

  /**
   * Attach the working branch to a run.
   *
   * The branch is recorded once the pipeline has created (or resumed) it,
   * because the actual branch name can gain an attempt suffix. Fields already
   * set are never clobbered (`COALESCE`), so pr_mention runs that recorded
   * their branch at start keep it.
   *
   * @param runId - Run id
   * @param branch - Git branch the run operates on
   */
  setRunBranch(runId: number, branch: string): void {
    this.db.run(`UPDATE runs SET branch = COALESCE(branch, ?) WHERE id = ?`, [branch, runId]);
  }

  /**
   * Replace the harness recorded for a run.
   *
   * The run is opened with the harness resolved from the environment at
   * startup, but a task description can override it; this keeps run history
   * (and the dashboard's per-harness stats) aligned with what actually ran.
   *
   * @param runId - Run id
   * @param harness - Effective harness id for the run
   */
  setRunHarness(runId: number, harness: string): void {
    this.db.run(`UPDATE runs SET harness = ? WHERE id = ?`, [harness, runId]);
  }

  /**
   * Attach the originating tracker ticket to a run.
   *
   * Fields already set are never clobbered (`COALESCE`), so a late snapshot
   * cannot erase metadata recorded at run start.
   *
   * @param runId - Run id
   * @param ticket - Ticket key, web URL, and/or markdown description
   */
  setRunTicket(runId: number, ticket: { key?: string; url?: string; description?: string }): void {
    const description = ticket.description?.trim() ? ticket.description : null;
    this.db.run(
      `UPDATE runs SET
         ticket_key = COALESCE(?, ticket_key),
         ticket_url = COALESCE(?, ticket_url),
         task_description = COALESCE(?, task_description)
       WHERE id = ?`,
      [
        ticket.key ?? null,
        ticket.url ?? null,
        description?.slice(0, MAX_DESCRIPTION_LENGTH) ?? null,
        runId,
      ],
    );
  }

  /**
   * Durably mark an in-progress run as interrupted by a clean worker stop
   * whose shutdown feedback the child already delivered (posted, or
   * deliberately skipped). The run row itself carries the marker, so orphan
   * recovery can suppress duplicate feedback without relying on a parent
   * shutdown snapshot or task-level retry timestamps.
   *
   * Only in-progress rows are marked: a run that finished normally during
   * shutdown must not be labelled a clean stop.
   *
   * @param runId - Run id
   */
  markCleanStop(runId: number): void {
    this.db.run(`UPDATE runs SET clean_stop = 1 WHERE id = ? AND status = 'in_progress'`, [runId]);
  }

  /**
   * Write a run's single terminal `outcome` stage, replacing any prior one.
   *
   * A run can be finished more than once: a retried base-sync, a late child
   * process that outlived a reap, or a manual recovery. Replacing the outcome
   * row instead of appending is what makes the write idempotent, so the
   * recorded terminal state converges on exactly one outcome however a prior
   * attempt was interrupted. Callers wrap this in the same transaction as the
   * `runs` update so a crash between the two writes cannot leave a terminal run
   * with a stale or missing outcome stage.
   *
   * @param runId - Run id
   * @param status - Terminal status
   * @param reason - Optional human-readable reason
   */
  private replaceOutcomeStage(runId: number, status: StageStatus, reason?: string): void {
    this.db.run(`DELETE FROM run_stages WHERE run_id = ? AND stage = 'outcome'`, [runId]);
    this.db.run(
      `INSERT INTO run_stages (run_id, stage, status, summary, detail, created_at)
       VALUES (?, 'outcome', ?, ?, NULL, ?)`,
      [runId, status, reason ?? null, Date.now()],
    );
  }

  /**
   * Delete a run and its stages. For runs opened only to show work live that
   * turned out to be no-ops (an auto-merge check whose PR was not ready).
   *
   * @param runId - Run id
   */
  discardRun(runId: number): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM run_stages WHERE run_id = ?", [runId]);
      this.db.run("DELETE FROM runs WHERE id = ?", [runId]);
    })();
  }

  /**
   * Mark a run terminal and record an `outcome` stage row.
   *
   * The row update and the outcome stage are one transaction, and the outcome
   * stage is replaced rather than appended, so calling this again for the same
   * run converges on the same end state instead of accumulating duplicate
   * outcomes or leaving a terminal run with no outcome after an interruption.
   *
   * @param runId - Run id
   * A success clears any classification a prior finish recorded; a deferred
   * run (it retries) records none.
   *
   * @param status - Terminal status
   * @param reason - Optional human-readable reason
   * @param outcome - Outcome class, failing stage/cause, and work status
   */
  finishRun(
    runId: number,
    status: Exclude<RunStatus, "in_progress">,
    reason?: string,
    outcome: RunOutcomeDetail = {},
  ): void {
    const classified = status === "failed" || status === "escalated" || status === "abandoned";
    const failure = classified ? outcome.failure : undefined;
    const work = status === "succeeded" ? undefined : outcome.work;
    this.db.transaction(() => {
      this.db.run(
        `UPDATE runs SET status = ?, outcome_reason = ?, finished_at = ?, step_active = 0,
           outcome_class = ?, failure_stage = ?, failure_cause = ?, work_status = ?, work_ref = ?
         WHERE id = ?`,
        [
          status,
          reason ?? null,
          Date.now(),
          failure?.outcomeClass ?? null,
          failure?.stage ?? null,
          failure?.cause ? redactText(failure.cause).slice(0, 1_000) : null,
          work?.status ?? null,
          work?.ref ?? null,
          runId,
        ],
      );
      this.replaceOutcomeStage(runId, status, reason);
    })();
    // Best-effort and outside the transaction: never fails or rolls back the finish.
    notifyRunFinished(this.db, runId);
  }

  /**
   * Settle a task's latest run as `abandoned` when it is still `deferred`.
   *
   * A deferred run promises an automatic retry. When the operator cancels the
   * task before that retry, nothing else ever settles the run, so it would keep
   * showing as "waiting to retry". The read and the conditional update share
   * one immediate transaction, so a run that moved on (or a newer run) is left
   * alone, and repeated calls are no-ops.
   *
   * @param taskKey - Task key whose latest run to settle
   * @param reason - Outcome reason recorded on the run
   * @returns The settled run id, or `null` when the latest run is not deferred
   */
  abandonDeferredRun(taskKey: string, reason: string): number | null {
    return this.db
      .transaction((): number | null => {
        const latest = this.db
          .query(
            `SELECT id, status FROM runs WHERE task_key = ?
             ORDER BY started_at DESC, id DESC LIMIT 1`,
          )
          .get(taskKey) as { id: number; status: string } | null;
        if (!latest || latest.status !== "deferred") return null;
        // Keep the time the run deferred; the wait before the cancel is not agent time.
        this.db.run(
          `UPDATE runs SET status = 'abandoned', outcome_reason = ?,
             finished_at = COALESCE(finished_at, ?), step_active = 0
           WHERE id = ? AND status = 'deferred'`,
          [reason, Date.now(), latest.id],
        );
        this.replaceOutcomeStage(latest.id, "abandoned", reason);
        return latest.id;
      })
      .immediate();
  }

  /** Finalize the latest run of a cancelled task (see `run-cancel.ts`). */
  cancelRunForTask(
    taskKey: string,
    options: { reason: string; notBefore?: number; now?: number },
  ): number | null {
    return cancelRunForTask(this.db, taskKey, options);
  }

  /**
   * Fail every `in_progress` run left over from a previous worker process.
   *
   * Only one worker owns a queue database, so any run still `in_progress`
   * when a worker starts was abandoned by a crashed or killed predecessor.
   * A late `finishRun` from an outlived subprocess still wins: it either
   * commits before the sweep (the conditional update then matches zero rows
   * for that id and the sweep leaves the run and its outcome alone) or after
   * it (overwriting the row and replacing the reaped outcome stage). The
   * sweep runs as an immediate transaction so it takes the write lock before
   * its orphan scan: a concurrent writer can then only commit before the scan
   * (making the conditional update match zero rows) or wait for the sweep's
   * commit, instead of invalidating the scan's snapshot mid-transaction with
   * `SQLITE_BUSY_SNAPSHOT`. Each run's conditional update and its outcome
   * stage are one transaction, and the sweep only touches rows that are still
   * `in_progress`, so repeated calls are no-ops.
   *
   * @param options - `notify: false` leaves the finish rules to the caller,
   *   which may know which runs it is about to resume
   * @returns Number of reaped runs
   */
  reapOrphanedRuns(options: ReapOrphanedRunsOptions = {}): number {
    return this.reapOrphanedRunIds(options).length;
  }

  /**
   * Same sweep as {@link reapOrphanedRuns}, returning the ids it reaped so a
   * recovery path can evaluate the finish rules once it knows which runs will
   * be resumed instead of failed for good.
   *
   * @param options - `notify: false` leaves the finish rules to the caller
   * @returns Ids of the runs reaped by this call
   */
  reapOrphanedRunIds(options: ReapOrphanedRunsOptions = {}): number[] {
    const reason = ORPHANED_FOLLOW_UP_REASON;
    const now = options.now ?? Date.now();
    const { reapedIds, exhausted } = this.db
      .transaction(() => {
        // Select inside the immediate transaction and update per id so a
        // concurrent writer (an outlived subprocess committing `finishRun`)
        // can never leave the row and its outcome stage disagreeing: a run
        // that is no longer `in_progress` matches zero rows and is left
        // untouched. `.immediate()` acquires the write lock at BEGIN, so the
        // scan's read snapshot cannot be invalidated by a write landing
        // between the SELECT and the UPDATE (Bun ignores an `{immediate:true}`
        // options object, so the method form is required).
        const orphans = this.db
          .query(`SELECT id, clean_stop FROM runs WHERE status = 'in_progress'`)
          .all() as Array<{ id: number; clean_stop: number }>;
        const ids: number[] = [];
        for (const orphan of orphans) {
          const orphanReason =
            orphan.clean_stop === 1
              ? "worker stopped cleanly; interruption feedback already handled"
              : reason;
          const result = this.db.run(
            `UPDATE runs SET status = 'failed', outcome_reason = ?, finished_at = ?, step_active = 0
             WHERE id = ? AND status = 'in_progress'`,
            [orphanReason, now, orphan.id],
          );
          if (result.changes === 1) {
            this.replaceOutcomeStage(orphan.id, "failed", orphanReason);
            ids.push(orphan.id);
          }
        }
        // Settle the consumed attempt here so a crash cannot split the two.
        const reapedRuns = ids.flatMap((id) => this.getRun(id) ?? []);
        const settled = settleOrphanedFollowUps(this.db, reapedRuns, {
          now,
          notify: false,
          ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
        });
        return { reapedIds: ids, exhausted: settled };
      })
      .immediate();
    // Notifications after the commit, so listeners never see uncommitted work.
    notifyOrphanedBaseSyncExhausted(this.db, exhausted, now);
    // Reaped runs never reached `endRun`, so their outputs files are still on disk.
    this.ingestSettledRunOutputs();
    // A reaped run is a failed run nothing retried: evaluate the finish rules
    // now that its outputs are readable. Best-effort; a later successful late
    // finish auto-resolves via the normal rule path. Recovery paths defer this
    // until their resume decision is known, so they pass `notify: false` and
    // call {@link notifySettledRun} for each run afterwards.
    if (options.notify ?? true) {
      for (const runId of reapedIds) notifyRunFinished(this.db, runId);
    }
    return reapedIds;
  }

  /**
   * Evaluate the run-finish notification rules for a run that settled outside
   * {@link finishRun} (a reaped orphan or a late recovery).
   *
   * @param runId - The settled run
   * @param options - Rule options; recovery skips the retry-exhausted alarm
   *   for a run it is about to resume
   */
  notifySettledRun(runId: number, options: RunFinishRuleOptions = {}): void {
    notifyRunFinished(this.db, runId, Date.now, options);
  }

  /**
   * Ingest outputs files left in `run-outputs/` by runs that settled without
   * `endRun` (a crashed or killed process, a reaped orphan, or a path that
   * calls {@link finishRun} directly). Files of runs still `in_progress`, and
   * of ids this database does not know, are left alone. Never throws.
   *
   * @param dir - Outputs directory (defaults to the workspace's)
   * @returns Number of records stored
   */
  ingestSettledRunOutputs(dir: string = runOutputsDir()): number {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return 0;
    }
    let stored = 0;
    for (const name of names) {
      const match = /^(\d+)\.jsonl$/.exec(name);
      if (!match) continue;
      const runId = Number(match[1]);
      try {
        const row = this.db.query(`SELECT status FROM runs WHERE id = ?`).get(runId) as {
          status: string;
        } | null;
        if (!row || row.status === "in_progress") continue;
      } catch (error) {
        warnOnce("outputs-sweep", error);
        return stored;
      }
      stored += ingestRunOutputsFile(this, runId, join(dir, name));
    }
    return stored;
  }

  /**
   * Load a run by id.
   *
   * @param id - Run id
   */
  getRun(id: number): RunRecord | null {
    const row = this.db.query(`SELECT * FROM runs WHERE id = ?`).get(id) as Record<
      string,
      unknown
    > | null;
    if (!row) {
      return null;
    }
    return this.rowToRun(row);
  }

  /** Build the WHERE clause and bind params for a {@link RunFilter}. */
  private filterClause(filter: RunFilter): { where: string; params: (string | number)[] } {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.taskKey) {
      clauses.push("task_key = ?");
      params.push(filter.taskKey);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.origin) {
      clauses.push("origin = ?");
      params.push(filter.origin);
    }
    if (filter.automationId) {
      clauses.push("automation_id = ?");
      params.push(filter.automationId);
    }
    if (filter.outcomeClass) {
      clauses.push("outcome_class = ?");
      params.push(filter.outcomeClass);
    }
    return { where: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "", params };
  }

  /**
   * List runs, most recent first.
   *
   * @param options - Optional filters, limit (default 100), and offset
   */
  listRuns(options: RunFilter & { limit?: number; offset?: number } = {}): RunRecord[] {
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const { where, params } = this.filterClause(options);
    const rows = this.db
      .query(`SELECT * FROM runs ${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRun(row));
  }

  /** Latest run from one queue execution, including harness failover attempts. */
  runForQueueClaim(queueClaim: string): RunRecord | null {
    const row = this.db
      .query("SELECT * FROM runs WHERE queue_claim = ? ORDER BY id DESC LIMIT 1")
      .get(queueClaim) as Record<string, unknown> | null;
    return row ? this.rowToRun(row) : null;
  }

  /**
   * Latest run per task key or PR web URL, ordered like {@link listRuns}
   * (started_at DESC, id DESC). One query for all values; `pr_url` has no
   * index, which is fine at the run counts a worker keeps.
   *
   * @param column - Run column to group by
   * @param values - Values to look up; duplicates are ignored
   */
  latestRunBy(column: "task_key" | "pr_url", values: string[]): Map<string, RunRecord> {
    const map = new Map<string, RunRecord>();
    const keys = [...new Set(values)];
    if (keys.length === 0) {
      return map;
    }
    const placeholders = keys.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT * FROM (
           SELECT *, ROW_NUMBER() OVER (
             PARTITION BY ${column} ORDER BY started_at DESC, id DESC
           ) AS rn
           FROM runs WHERE ${column} IN (${placeholders})
         ) WHERE rn = 1`,
      )
      .all(...keys) as Record<string, unknown>[];
    for (const row of rows) {
      map.set(row[column] as string, this.rowToRun(row));
    }
    return map;
  }

  /**
   * Count runs matching a filter (pagination totals).
   *
   * @param filter - Optional task-key/status/origin filter
   */
  countFilteredRuns(filter: RunFilter = {}): number {
    const { where, params } = this.filterClause(filter);
    const row = this.db.query(`SELECT COUNT(*) AS count FROM runs ${where}`).get(...params) as {
      count: number;
    };
    return row.count;
  }

  /**
   * Aggregate run statistics over a time window.
   *
   * Rates are computed over terminal runs only (in-progress and deferred runs
   * have no outcome yet). Durations use `finished_at - started_at` of
   * succeeded runs — a proxy for ticket-to-PR time, since the schema has no
   * PR-created timestamp.
   *
   * @param windowMs - Include runs started within the last `windowMs`
   *                   milliseconds; `null` for all time
   * @param timeZone - IANA zone for the activity buckets (default: worker host zone)
   */
  getStats(windowMs: number | null, timeZone: string = hostTimeZone()): RunStats {
    const now = Date.now();
    const since = windowMs === null ? 0 : now - windowMs;
    const rows = this.db
      .query(
        `SELECT origin, harness, status, pr_url, started_at, finished_at
         FROM runs WHERE started_at >= ? ORDER BY started_at ASC`,
      )
      .all(since) as {
      origin: RunOrigin;
      harness: string | null;
      status: RunStatus;
      pr_url: string | null;
      started_at: number;
      finished_at: number | null;
    }[];

    const byStatus: Record<RunStatus, number> = {
      in_progress: 0,
      succeeded: 0,
      failed: 0,
      deferred: 0,
      escalated: 0,
      abandoned: 0,
    };
    const byOrigin: Record<RunOrigin, number> = {
      task: 0,
      error_monitor: 0,
      pr_mention: 0,
      ci_fix: 0,
      conflict_resolution: 0,
      auto_merge: 0,
      scheduled: 0,
      estimate: 0,
      manual: 0,
      local: 0,
    };
    const byOriginStatus = Object.fromEntries(
      Object.keys(byOrigin).map((origin) => [
        origin,
        { succeeded: 0, failed: 0, escalated: 0, abandoned: 0 },
      ]),
    ) as Record<RunOrigin, RunStatsOutcomeCounts>;
    const rateBasis = { terminal: 0, succeeded: 0, escalated: 0 };
    const weekCounts = new Map<string, number>();
    const harnesses = new Map<
      string,
      { runs: number; byStatus: Map<RunStatus, number>; durations: number[] }
    >();
    const durations: number[] = [];

    for (const row of rows) {
      byStatus[row.status] += 1;
      byOrigin[row.origin] = (byOrigin[row.origin] ?? 0) + 1;

      const week = weekStartIso(row.started_at);
      weekCounts.set(week, (weekCounts.get(week) ?? 0) + 1);

      const counted = row.origin !== STATS_EXCLUDED_ORIGIN;
      if (isTerminalStatus(row.status)) {
        byOriginStatus[row.origin] ??= { succeeded: 0, failed: 0, escalated: 0, abandoned: 0 };
        byOriginStatus[row.origin][row.status] += 1;
        if (counted) {
          rateBasis.terminal += 1;
          if (row.status === "succeeded") rateBasis.succeeded += 1;
          if (row.status === "escalated") rateBasis.escalated += 1;
        }
      }

      // Median duration and per-harness rows describe agent work, so they skip
      // auto-merge gate verdicts (which always carry the PR they checked).
      if (!counted) continue;

      if (row.status === "succeeded" && row.finished_at !== null && row.pr_url) {
        durations.push(row.finished_at - row.started_at);
      }

      const harnessKey = row.harness ?? "unknown";
      let harness = harnesses.get(harnessKey);
      if (!harness) {
        harness = { runs: 0, byStatus: new Map(), durations: [] };
        harnesses.set(harnessKey, harness);
      }
      harness.runs += 1;
      harness.byStatus.set(row.status, (harness.byStatus.get(row.status) ?? 0) + 1);

      if (row.status === "succeeded" && row.finished_at !== null) {
        harness.durations.push(row.finished_at - row.started_at);
      }
    }

    const { terminal } = rateBasis;

    return {
      totals: { runs: rows.length, byStatus },
      successRate: terminal > 0 ? rateBasis.succeeded / terminal : null,
      escalationRate: terminal > 0 ? rateBasis.escalated / terminal : null,
      rateBasis,
      runsPerWeek: [...weekCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([weekStart, count]) => ({ weekStart, count })),
      medianDurationMs: median(durations),
      byHarness: [...harnesses.entries()]
        .sort(([, a], [, b]) => b.runs - a.runs)
        .map(([harness, data]) => ({
          harness,
          runs: data.runs,
          succeeded: data.byStatus.get("succeeded") ?? 0,
          failed: data.byStatus.get("failed") ?? 0,
          escalated: data.byStatus.get("escalated") ?? 0,
          medianDurationMs: median(data.durations),
        })),
      byOrigin,
      byOriginStatus,
      activity: computeRunActivity(rows, timeZone, since, now),
    };
  }

  /** Succeeded auto-merge and automation runs for the stats "shipped" metric. */
  listShippedRunCandidates(since: number): ShippedRunCandidates {
    return listShippedRunCandidates(this.db, since);
  }

  /**
   * List a run's stages in insertion order.
   *
   * @param runId - Run id
   */
  listStages(runId: number): RunStageRecord[] {
    const rows = this.db
      .query(`SELECT * FROM run_stages WHERE run_id = ? ORDER BY id ASC`)
      .all(runId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: row.id as number,
      runId: row.run_id as number,
      stage: row.stage as RunStage,
      status: row.status as StageStatus,
      summary: (row.summary as string | null) ?? undefined,
      detail: (row.detail as string | null) ?? undefined,
      createdAt: row.created_at as number,
      ...(typeof row.started_at === "number" ? { startedAt: row.started_at } : {}),
    }));
  }

  /** Map a SQLite row to a {@link RunRecord}. */
  private rowToRun(row: Record<string, unknown>): RunRecord {
    return {
      id: row.id as number,
      origin: row.origin as RunOrigin,
      queueClaim: (row.queue_claim as string | null) ?? undefined,
      taskKey: (row.task_key as string | null) ?? undefined,
      tracker: (row.tracker as string | null) ?? undefined,
      team: (row.team as string | null) ?? undefined,
      harness: (row.harness as string | null) ?? undefined,
      branch: (row.branch as string | null) ?? undefined,
      repo: (row.repo as string | null) ?? undefined,
      prNumber: (row.pr_number as number | null) ?? undefined,
      prUrl: (row.pr_url as string | null) ?? undefined,
      status: row.status as RunStatus,
      outcomeReason: (row.outcome_reason as string | null) ?? undefined,
      startedAt: row.started_at as number,
      finishedAt: (row.finished_at as number | null) ?? undefined,
      attempt: (row.attempt as number | null) ?? undefined,
      automationId: (row.automation_id as string | null) ?? undefined,
      ticketKey: (row.ticket_key as string | null) ?? undefined,
      ticketUrl: (row.ticket_url as string | null) ?? undefined,
      taskDescription: (row.task_description as string | null) ?? undefined,
      step: typeof row.step === "string" ? row.step : undefined,
      stepStartedAt: typeof row.step_started_at === "number" ? row.step_started_at : undefined,
      stepActive: row.status === "in_progress" && row.step_active === 1,
      cleanStop: (row.clean_stop as number | null) === 1 ? true : undefined,
      prFailure: typeof row.pr_failure === "string" ? row.pr_failure : undefined,
      outcomeClass: isRunOutcomeClass(row.outcome_class) ? row.outcome_class : undefined,
      failureStage: typeof row.failure_stage === "string" ? row.failure_stage : undefined,
      failureCause: typeof row.failure_cause === "string" ? row.failure_cause : undefined,
      workStatus: isRunWorkStatus(row.work_status) ? row.work_status : undefined,
      workRef: typeof row.work_ref === "string" ? row.work_ref : undefined,
    };
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close();
  }
}

// ---------------------------------------------------------------------------
// Module-level current-run context.
//
// Task processing is strictly sequential (CLI lock manager; webhook PQueue
// with concurrency 1), so a single ambient run id is safe and avoids
// threading a recorder through the deeply nested pipeline.
// ---------------------------------------------------------------------------

let currentStore: RunStore | null = null;
let currentRunId: number | null = null;
let currentRunMeta: RunMeta | null = null;
/** First classified failure noted for the current run (see {@link noteRunFailure}). */
let pendingFailure: RunFailure | null = null;

/**
 * Identity of the run currently being processed, for ambient consumers such
 * as the harness-log sink that need to attribute an execution to a run.
 */
export interface ActiveRunContext {
  id: number;
  origin: RunOrigin;
  taskKey?: string;
  harness?: string;
}

/**
 * The run currently being processed, or null when no run is active (e.g. a
 * spawn from a code path that does not record runs, or between the end of one
 * run and the start of the next). Task processing is strictly sequential, so
 * there is at most one active run.
 */
export function getActiveRunContext(): ActiveRunContext | null {
  if (currentRunId === null || currentRunMeta === null) {
    return null;
  }
  return {
    id: currentRunId,
    origin: currentRunMeta.origin,
    taskKey: currentRunMeta.taskKey,
    harness: currentRunMeta.harness,
  };
}

/** Log a recording failure without ever propagating it into the pipeline. */
function warnOnce(action: string, error: unknown): void {
  console.warn(`⚠️  Run recording (${action}) failed: ${(error as Error).message}`);
}

/**
 * Start recording a run. Replaces any dangling previous context.
 *
 * @param meta - Run origin and metadata
 */
export function beginRun(meta: RunMeta): void {
  pendingFailure = null;
  try {
    currentStore ??= new RunStore();
    currentRunId = currentStore.createRun(meta);
    currentRunMeta = meta;
    exportRunIdentity(currentRunId);
  } catch (error) {
    currentRunId = null;
    currentRunMeta = null;
    restoreRunIdentity();
    warnOnce("begin", error);
  }
}

/** Identity env values present before this process exported its own run's. */
let inheritedIdentity: { runId?: string; outputs?: string } | null = null;

/**
 * Export the active run's id and outputs file into `process.env`, so every
 * harness spawned while the run is active (they all inherit or spread
 * `process.env`) sees `DEVINTERN_RUN_ID` / `DEVINTERN_RUN_OUTPUTS`.
 */
function exportRunIdentity(runId: number): void {
  inheritedIdentity ??= {
    runId: process.env[RUN_ID_ENV],
    outputs: process.env[RUN_OUTPUTS_ENV],
  };
  const outputs = runOutputsPath(runId);
  process.env[RUN_ID_ENV] = String(runId);
  process.env[RUN_OUTPUTS_ENV] = outputs;
  try {
    // Tools may append with plain shell redirection, so the directory must exist.
    mkdirSync(dirname(outputs), { recursive: true, mode: 0o700 });
  } catch (error) {
    warnOnce("outputs-dir", error);
  }
}

/** Put back whatever identity env this process inherited from its parent. */
function restoreRunIdentity(): void {
  if (!inheritedIdentity) return;
  for (const [key, value] of [
    [RUN_ID_ENV, inheritedIdentity.runId],
    [RUN_OUTPUTS_ENV, inheritedIdentity.outputs],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  inheritedIdentity = null;
}

/** Track step execution without allowing observability failures to stop work. */
export function beginRunStep(step: string): () => void {
  const store = currentStore;
  const runId = currentRunId;
  if (!store || runId === null) return () => {};
  try {
    const startedAt = store.startStep(runId, step);
    return () => {
      try {
        store.completeStep(runId, step, startedAt);
      } catch (error) {
        warnOnce("step-exit", error);
      }
    };
  } catch (error) {
    warnOnce("step-entry", error);
    return () => {};
  }
}

/** Stage outcome, summary, detail, and when its work began (the dashboard orders by it). */
interface RunStageInput {
  status: StageStatus;
  summary?: string;
  detail?: unknown;
  startedAt?: number;
}

/**
 * Record a pipeline stage for the current run (no-op when no run is active).
 *
 * @param stage - Pipeline stage name
 * @param data - Stage outcome, summary, and optional structured detail
 */
export function recordRunStage(stage: RunStage, data: RunStageInput): void {
  if (currentRunId !== null) {
    recordStageForRun(currentRunId, stage, data);
  }
}

/**
 * Append a stage to a specific run, even one that ended: post-run consumers
 * (automatic defect reports) run after {@link endRun}. No-op without a store.
 *
 * @param runId - Run id captured before the run ended
 * @param stage - Pipeline stage name
 * @param data - Stage outcome, summary, and optional structured detail
 */
export function recordStageForRun(runId: number, stage: RunStage, data: RunStageInput): void {
  if (currentStore === null) {
    return;
  }
  try {
    const detail = data.detail === undefined ? undefined : JSON.stringify(data.detail);
    const { status, summary, startedAt } = data;
    currentStore.addStage(runId, stage, status, summary, detail, startedAt);
  } catch (error) {
    warnOnce(`stage:${stage}`, error);
  }
}

/**
 * Replace a stage already recorded for the current run (no-op when no run is
 * active or the stage was never written).
 *
 * Used when a later phase corrects an early record — the implementation stage
 * is written before finalize, which may then discover that verification
 * halted. Keeping a single row means the dashboard and session pickup both see
 * the corrected status.
 *
 * @param stage - Pipeline stage name
 * @param data - Corrected stage outcome, summary, and optional structured detail
 */
export function replaceRunStage(stage: RunStage, data: RunStageInput): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    const detail = data.detail === undefined ? undefined : JSON.stringify(data.detail);
    const { status, summary, startedAt } = data;
    currentStore.replaceStage(currentRunId, stage, status, summary, detail, startedAt);
  } catch (error) {
    warnOnce(`stage:${stage}`, error);
  }
}

/**
 * Latest record for a stage on the current run, when one exists.
 *
 * @param stage - Pipeline stage name
 */
export function latestRunStage(stage: RunStage): RunStageRecord | undefined {
  if (currentStore === null || currentRunId === null) {
    return undefined;
  }
  try {
    return currentStore
      .listStages(currentRunId)
      .filter((record) => record.stage === stage)
      .at(-1);
  } catch {
    // Recording is best-effort; a read failure means "not recorded yet".
    return undefined;
  }
}

/**
 * Whether the current run already recorded a stage.
 *
 * Used where a stage is written early (before auto-review can interrupt the
 * process) and the later pipeline pass must not duplicate or regress it.
 *
 * @param stage - Pipeline stage name
 */
export function hasRunStage(stage: RunStage): boolean {
  if (currentStore === null || currentRunId === null) {
    return false;
  }
  try {
    return currentStore.listStages(currentRunId).some((record) => record.stage === stage);
  } catch {
    // Recording is best-effort; a read failure means "not recorded yet".
    return false;
  }
}

/**
 * Attach the created PR to the current run (no-op when no run is active).
 *
 * @param pr - Repo slug, PR number, and URL
 */
export function recordRunPr(pr: { repo?: string; prNumber?: number; url?: string }): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunPr(currentRunId, pr);
  } catch (error) {
    warnOnce("pr", error);
  }
}

/**
 * Record on the current run that PR creation failed after the push (no-op
 * when no run is active). The dependency gate reads it so a dependent task
 * does not start from a default branch that lacks this run's work.
 *
 * @param message - Failure message
 */
export function recordRunPrFailure(message: string): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunPrFailure(currentRunId, message);
  } catch (error) {
    warnOnce("pr-failure", error);
  }
}

/**
 * Attach the working branch to the current run (no-op when no run is active).
 * Called once the pipeline has created or resumed the feature branch, since
 * the actual branch name can gain an attempt suffix that is unknowable at
 * `beginRun` time.
 *
 * @param branch - Git branch the run operates on
 */
export function recordRunBranch(branch: string): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunBranch(currentRunId, branch);
  } catch (error) {
    warnOnce("branch", error);
  }
}

/**
 * Override the harness recorded for the current run (no-op when no run is
 * active). Called once a task description's execution preference resolved to a
 * different harness than the one resolved at startup, so run history and the
 * dashboard attribute the run correctly.
 *
 * @param harness - Effective harness id
 */
export function recordRunHarness(harness: string): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunHarness(currentRunId, harness);
    if (currentRunMeta) {
      currentRunMeta.harness = harness;
    }
  } catch (error) {
    warnOnce("harness", error);
  }
}

/**
 * Attach the originating tracker ticket to the current run (no-op when no run
 * is active). Used to snapshot the ticket's description once task details are
 * formatted, preserving what was asked even if the ticket changes later.
 *
 * @param ticket - Ticket key, web URL, and/or markdown description
 */
export function recordRunTicket(ticket: {
  key?: string;
  url?: string;
  description?: string;
}): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunTicket(currentRunId, ticket);
  } catch (error) {
    warnOnce("ticket", error);
  }
}

/**
 * Mark a specific run as a clean stop once its interruption feedback has been
 * handled (no-op when no run has been recorded in this process). Best-effort:
 * a storage failure is logged and left for orphan recovery to treat as an
 * unreported crash, which only ever means a duplicate comment — never a
 * stranded ticket.
 *
 * The run id is captured by the caller when the stop signal arrives, so a run
 * the process starts while shutdown feedback is still being delivered is never
 * mislabelled.
 *
 * @param runId - Run id captured at signal time
 */
export function markRunCleanStop(runId: number): void {
  if (currentStore === null) {
    return;
  }
  try {
    currentStore.markCleanStop(runId);
  } catch (error) {
    warnOnce("clean-stop", error);
  }
}

/**
 * Classify the current run's failure at the point it is known (a stage's
 * catch block, a step's halt). The first note wins: a later, more generic
 * failure path (the incomplete-implementation escalation, the task failure
 * handler) must not overwrite the real cause. No-op when no run is active.
 *
 * @param failure - Class, failing stage, and redacted cause
 */
export function noteRunFailure(failure: RunFailure): void {
  if (currentRunId === null || pendingFailure !== null) return;
  pendingFailure = failure;
}

/** The current run's last recorded step (see {@link beginRunStep}), if any. */
export function currentRunStep(): string | undefined {
  if (currentStore === null || currentRunId === null) return undefined;
  try {
    return currentStore.getRun(currentRunId)?.step;
  } catch {
    return undefined;
  }
}

/** The failure noted for the current run, if any. */
export function pendingRunFailure(): RunFailure | undefined {
  return pendingFailure ?? undefined;
}

/**
 * Finish the current run and clear the context (no-op when no run is active).
 *
 * A failure noted with {@link noteRunFailure} takes precedence over
 * `outcome.failure` (the caller's default for its path).
 *
 * @param status - Terminal status
 * @param reason - Optional human-readable reason
 * @param outcome - Default classification and work status for this path
 */
export function endRun(
  status: Exclude<RunStatus, "in_progress">,
  reason?: string,
  outcome: RunOutcomeDetail = {},
): void {
  const failure = pendingFailure ?? outcome.failure;
  pendingFailure = null;
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    ingestRunOutputsFile(currentStore, currentRunId, runOutputsPath(currentRunId));
    currentStore.finishRun(currentRunId, status, reason, {
      ...(failure ? { failure } : {}),
      ...(outcome.work ? { work: outcome.work } : {}),
    });
  } catch (error) {
    warnOnce("end", error);
  } finally {
    currentRunId = null;
    currentRunMeta = null;
    restoreRunIdentity();
  }
}
