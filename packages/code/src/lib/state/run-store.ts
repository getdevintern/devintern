/**
 * Run record storage.
 *
 * `RunStore` owns the `runs` / `run_stages` tables in the shared workspace
 * `queue.db`: it opens runs, appends and replaces stage rows, settles runs
 * (finish, discard, abandon, orphan reap), and answers the dashboard's run
 * queries. Row mapping lives in `run-rows.ts`; the ambient per-process
 * recorder that instruments the pipeline lives in `run-recorder.ts`.
 */
import { redactText } from "@devintern/utils";
import { Database } from "bun:sqlite";
import { readdirSync } from "fs";
import { join } from "path";
import { hostTimeZone } from "./run-activity";
import { queryRunStats } from "./run-stats";
import type { RunStats } from "./run-stats";
import { configureSqliteConnection } from "./sqlite";
import { cancelRunForTask } from "./run-cancel";
import { recordPlanPrUpdate } from "./plan-task-events";
import { RunModelRoutingTable } from "./run-model-routing";
import { listSplitTasks } from "./run-model-splits";
import type { SplitTask } from "./run-model-splits";
import { RunAgentUsageTable } from "./run-agent-usage";
import { queryAgentUsageBreakdown } from "./run-agent-usage-breakdown";
import type { AgentUsageBreakdown, AgentUsageScope } from "./run-agent-usage-breakdown";
import { ownerProcessColumns } from "./run-owner";
import { RunPrWorkReader } from "./run-pr-work";
import { initRunsSchema } from "./run-schema";
import { listShippedRunCandidates } from "./run-shipped";
import type { ShippedRunCandidates } from "./run-shipped";
import { appendStageRow, replaceStageRows } from "./run-stage-rows";
import { prepareQueueDbDirectory, resolveQueueDbPath } from "./webhook-queue";
import { runOutputsDir } from "../workspace/paths";
import { ingestRunOutputsFile, insertRunOutputs, listRunOutputs } from "./run-outputs";
import type { RunOutputRecord, StoredRunOutput } from "./run-outputs";
import { latestRunBy, listDescribedRuns } from "./run-lookups";
import type { DescribedRun } from "./run-lookups";
import { listRunSuggestions, saveRunSuggestions } from "./run-suggestions";
import type { StoredRunSuggestion } from "./run-suggestions";
import type { RunSuggestion } from "../agent/run-suggestions";
import { notifyRunFinished } from "../notifications/run-rules";
import type { RunFinishRuleOptions } from "../notifications/run-rules";
import type { RunWork } from "./run-outcome";
import { findRunForSpawn, settleInProgressRunOnDb } from "./run-dead-settlement";
import type { SettleInProgressRunInput } from "./run-dead-settlement";
import {
  notifyOrphanedBaseSyncExhausted,
  ORPHANED_FOLLOW_UP_REASON,
  settleOrphanedFollowUps,
} from "./orphaned-follow-ups";
import { runFromRow, stageFromRow } from "./run-rows";
import { runWhereClause } from "./run-search";
import type {
  DeadRunSelector,
  ReapOrphanedRunsOptions,
  RunFilter,
  RunMeta,
  RunOutcomeDetail,
  RunPush,
  RunRecord,
  RunStage,
  RunStageRecord,
  RunStatus,
  StageStatus,
} from "./run-types";

/** Cap persisted ticket descriptions so a huge ticket cannot bloat the DB. */
const MAX_DESCRIPTION_LENGTH = 20_000;

/** Log a recording failure without ever propagating it into the pipeline. */
export function warnRunRecordingFailure(action: string, error: unknown): void {
  console.warn(`⚠️  Run recording (${action}) failed: ${(error as Error).message}`);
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

  /** Store the follow-up suggestions an agent reported for a run (open ones are replaced). */
  saveSuggestions(runId: number, suggestions: readonly RunSuggestion[]): number {
    return saveRunSuggestions(this.db, runId, suggestions);
  }

  /** Suggestions stored for a run, in report order. */
  listSuggestions(runId: number): StoredRunSuggestion[] {
    return listRunSuggestions(this.db, runId);
  }

  /** Model and token usage of each agent process of a run. */
  get agentUsage(): RunAgentUsageTable {
    return new RunAgentUsageTable(this.db);
  }

  /** Which rule chose each run's implementation model. */
  get modelRouting(): RunModelRoutingTable {
    return new RunModelRoutingTable(this.db);
  }

  /** Agent time and tokens by step, harness, and model. */
  agentUsageBreakdown(scope: AgentUsageScope): AgentUsageBreakdown {
    return queryAgentUsageBreakdown(this.db, scope);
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
    const { ownerPid, ownerStartedAt } = ownerProcessColumns(meta);
    const result = this.db.run(
      `INSERT INTO runs (origin, task_key, tracker, team, harness, branch, repo, pr_number, pr_url,
       automation_id, ticket_key, ticket_url, queue_claim, status, started_at, attempt,
       dashboard_chat_id, dashboard_proposal_id, dashboard_actor, owner_pid, owner_started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, ?, ?, ?)`,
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
        meta.dashboardChatId ?? null,
        meta.dashboardProposalId ?? null,
        meta.dashboardActor ?? null,
        ownerPid,
        ownerStartedAt ?? null,
      ],
    );
    return Number(result.lastInsertRowid);
  }

  /** Point an in-progress run at the child process that now owns it. */
  setRunOwnerProcess(runId: number, pid: number, startedAt: number | undefined): void {
    this.db.run(
      `UPDATE runs SET owner_pid = ?, owner_started_at = ?
       WHERE id = ? AND status = 'in_progress'`,
      [pid, startedAt ?? null, runId],
    );
  }

  /** Record where a settled run's unfinished work went. */
  setRunWork(runId: number, work: RunWork): void {
    this.db.run(`UPDATE runs SET work_status = ?, work_ref = ? WHERE id = ?`, [
      work.status,
      work.ref ?? null,
      runId,
    ]);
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
   * Record a push of the run's work branch: without `confirmed` before the push
   * starts, with it once git reported success. A confirmed push stays
   * confirmed when a later push of the same branch is recorded.
   *
   * @param runId - Run id
   * @param push - Branch, commit, and whether the push is known to have landed
   */
  setRunPush(runId: number, push: RunPush): void {
    this.db.run(
      `UPDATE runs SET push_branch = ?1, push_sha = ?2, push_before = ?3,
         push_confirmed = CASE WHEN push_branch = ?1 AND push_confirmed = 1 THEN 1 ELSE ?4 END
       WHERE id = ?5`,
      [push.branch, push.sha, push.before ?? null, push.confirmed ? 1 : 0, runId],
    );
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
   * Delete a run with its stages and agent usage. For runs opened only to show
   * work live that turned out to be no-ops (an auto-merge check whose PR was not
   * ready).
   *
   * @param runId - Run id
   */
  discardRun(runId: number): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM run_stages WHERE run_id = ?", [runId]);
      this.agentUsage.deleteRun(runId);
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
    recordPlanPrUpdate(this.db, runId);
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
   * Settle one still-`in_progress` run whose owning process died, using the
   * same conditional update and outcome stage as `reapOrphanedRuns`. A run the
   * child already settled is left untouched; a newer run is never selected.
   *
   * @returns The run after settlement, or `null` when nothing was changed
   */
  settleInProgressRun(options: SettleInProgressRunInput): RunRecord | null {
    const id = settleInProgressRunOnDb(this.db, options);
    if (id === null) return null;
    if (options.notify ?? true) {
      try {
        notifyRunFinished(this.db, id);
      } catch {
        // Best-effort: a notification failure must not undo settlement.
      }
    }
    return this.getRun(id);
  }

  /** Whether any run, in any status, matches the spawn `selector`. */
  hasRunForSpawn(selector: DeadRunSelector): boolean {
    return findRunForSpawn(this.db, selector) !== null;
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
        warnRunRecordingFailure("outputs-sweep", error);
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
    return runFromRow(row);
  }

  /**
   * List runs, most recent first.
   *
   * @param options - Optional filters, limit (default 100), and offset
   */
  listRuns(options: RunFilter & { limit?: number; offset?: number } = {}): RunRecord[] {
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const { where, params } = runWhereClause(this.db, options);
    const rows = this.db
      .query(`SELECT * FROM runs ${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, unknown>[];
    return rows.map(runFromRow);
  }

  /** Latest run from one queue execution, including harness failover attempts. */
  runForQueueClaim(queueClaim: string): RunRecord | null {
    const row = this.db
      .query("SELECT * FROM runs WHERE queue_claim = ? ORDER BY id DESC LIMIT 1")
      .get(queueClaim) as Record<string, unknown> | null;
    return row ? runFromRow(row) : null;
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
    return latestRunBy(this.db, column, values);
  }

  /** Runs with a task description on any of these PR URLs or task keys, latest first. */
  describedRuns(wanted: { prUrls: string[]; taskKeys: string[] }): DescribedRun[] {
    return listDescribedRuns(this.db, wanted);
  }

  /**
   * Count runs matching a filter (pagination totals).
   *
   * @param filter - Optional run filter
   */
  countFilteredRuns(filter: RunFilter = {}): number {
    const { where, params } = runWhereClause(this.db, filter);
    const row = this.db.query(`SELECT COUNT(*) AS count FROM runs ${where}`).get(...params) as {
      count: number;
    };
    return row.count;
  }

  /**
   * Aggregate run statistics over a time window; see {@link queryRunStats}.
   *
   * @param windowMs - Include runs started within the last `windowMs`
   *                   milliseconds; `null` for all time
   * @param timeZone - IANA zone for the activity buckets (default: worker host zone)
   */
  getStats(windowMs: number | null, timeZone: string = hostTimeZone()): RunStats {
    return queryRunStats(this.db, windowMs, timeZone);
  }

  /** Succeeded auto-merge and automation runs for the stats "shipped" metric. */
  listShippedRunCandidates(since: number): ShippedRunCandidates {
    return listShippedRunCandidates(this.db, since);
  }

  /** Runs and agent work behind the PR outcomes by implementation model. */
  get prWork(): RunPrWorkReader {
    return new RunPrWorkReader(this.db);
  }

  /** Tasks a split rule assigned a model to at or after `since` (epoch ms). */
  listSplitTasks(since: number): SplitTask[] {
    return listSplitTasks(this.db, since);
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
    return rows.map(stageFromRow);
  }

  /** Close the underlying SQLite connection. */
  close(): void {
    this.db.close();
  }
}
