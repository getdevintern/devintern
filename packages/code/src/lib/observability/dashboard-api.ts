/**
 * Dashboard API
 *
 * JSON handlers over the worker's local state (SQLite run records, agent PRs,
 * cursors, queue counts, plus the tailed worker capture files). Most reads use
 * a lazily opened database; explicit local actions also write retry/audit state.
 * `dashboard-server.ts` maps the handlers to routes.
 *
 * The database may not exist yet (fresh install, worker never run) or may
 * predate some tables (older versions). Every handler degrades to an empty
 * state instead of failing, so the dashboard always renders.
 */

import { existsSync } from "fs";
import { resolve } from "path";

import { LockManager } from "../lock-manager";
import type {
  AutomationScheduleStatus,
  DashboardAutomationActions,
  ManualTriggerOutcome,
} from "../automation/acquirer";
import { RunStore } from "../state/run-recorder";
import { RUN_OUTCOME_CLASSES, isRunOutcomeClass } from "../state/run-outcome";
import type { RunOutcomeClass } from "../state/run-outcome";
import { hostTimeZone, isValidTimeZone } from "../state/run-activity";
import type { RunOrigin, RunRecord, RunStageRecord, RunStatus } from "../state/run-recorder";
import { InjectedTaskStore } from "../state/injected-tasks";
import { readRunLineage } from "../state/run-lineage";
import { readTaskDependents } from "./task-links";
import type { InjectedTask } from "../state/injected-tasks";
import type { ScheduleSnapshot } from "../worker/schedule";
import type { QueuedJobSnapshot } from "../worker/supervisor";
import {
  isRunRetriable,
  RunRetryAuditStore,
  ScheduledRetryStore,
  spawnCliForceRetry,
} from "../state/run-retry";
import type {
  RetryActor,
  RetryEligibility,
  RetryKind,
  RunRetryAuditEntry,
  SpawnedRetryProcess,
} from "../state/run-retry";
import { readWorkerLogs } from "./worker-logs";
import type { LogEntry, WorkerLogLevel, WorkerLogsResult } from "./worker-logs";
import { harnessLogsDir, listHarnessLogs, readHarnessLogContent } from "./harness-logs";
import type { HarnessLogContent, HarnessLogFile } from "./harness-logs";
import { listRunArtifacts, readRunArtifact } from "./task-artifacts";
import type { TaskArtifactContent, TaskArtifactFile } from "./task-artifacts";
import { WebhookQueue } from "../state/webhook-queue";
import {
  injectedChildStillRunningMessage,
  interruptedChildStillRunning,
} from "../workspace/injected-recovery";
import { resolveWorkspaceDir } from "../workspace/paths";
import { relayWorkerView } from "../relay/worker-identity";
import { lastExitView, readWorkerLifecycle, stoppedWorkerExit } from "../worker/lifecycle";
import type { WorkerLastExitView } from "../worker/lifecycle";
import {
  readDashboardQueueStatuses,
  readDashboardRelayStats,
  resolveDashboardHistoryDbPath,
  resolveDashboardQueueDbPath,
} from "./dashboard-db";
import { WorkerState } from "../state/worker-state";
import type { Cursor } from "../state/worker-state";
import { DEFAULT_MERGED_PR_LIMIT, parseAgentPrsQuery, toAgentPrViews } from "./dashboard-agent-prs";
import type { AgentPrView } from "./dashboard-agent-prs";
import { deriveTaskTitle } from "./task-title";
import {
  createCachedWorkspaceSourcesLoader,
  readConfiguredSourceHealth,
} from "./dashboard-sources";
import type { ConfiguredSource, DashboardSourcesResult } from "./dashboard-sources";
import { readStats } from "./dashboard-stats";
import type { DashboardStats } from "./dashboard-stats";
import { scheduledJobRunFilter, toAutomationView } from "./dashboard-automation-view";
import type { DashboardAutomationView } from "./dashboard-automation-view";
import { RUN_ORIGINS, RUN_STATUSES } from "./dashboard-run-filters";
import { withAgentStartFailures } from "./agent-start-health";
import { withDailyCap } from "../worker/daily-cap";

const STATS_WINDOWS: Record<string, number | null> = {
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
  all: null,
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const LOG_LEVELS: (WorkerLogLevel | "all")[] = ["all", "info", "warn", "error"];
const DEFAULT_LOG_LIMIT = 500;
const MAX_LOG_LIMIT = 1000;

/** Name of the worker daemon's lock file (see `startWorker`). */
const WORKER_LOCK_FILE = ".worker.lock";

export interface ApiResponse {
  status: number;
  body: unknown;
}

export interface DashboardDataOptions {
  dbPath?: string;
  queueDbPath?: string;
  /** Project root used to locate the worker lock file. */
  workingDir?: string;
  /**
   * Workspace home holding the worker lock, worker capture files, and harness
   * transcripts. Defaults to `resolveWorkspaceDir()`; a standalone dashboard
   * passes its `--workspace` value here so liveness and transcripts follow the
   * same workspace as the queue counts.
   */
  workspaceDir?: string;
  /** Live working-window snapshot from the worker (embedded only; standalone returns null). */
  scheduleSnapshot?: () => ScheduleSnapshot | null;
  /**
   * How a retry is executed. `spawn` (default) starts a detached CLI
   * subprocess — correct for a standalone `devintern dashboard` running
   * inside a repo. `schedule` inserts a row into the workspace DB that the
   * workspace worker drains through its normal fleet pipeline (routing,
   * per-repo worktree, env, repo lock); used when the dashboard runs
   * alongside the fleet worker.
   */
  retryMode?: "spawn" | "schedule";
  /** How long a triggered retry blocks retries of its task; defaults to INFLIGHT_RETRY_TTL_MS. */
  inflightRetryTtlMs?: number;
  /** How long a manual automation run blocks re-triggers; defaults to INFLIGHT_RETRY_TTL_MS. */
  inflightAutomationTtlMs?: number;
  /**
   * Automation listing/triggering overrides. The workspace worker passes its
   * in-process scheduler so manual runs ride the exact scheduled pipeline; a
   * standalone dashboard passes the workspace's read-only catalog. When
   * omitted, no automations are listed.
   */
  automationActions?: DashboardAutomationActions;
  /** Directories to search for worker capture files (primary first). */
  logDirs?: string[];
  /** Tail window per capture file; tests shrink this for truncation cases. */
  maxLogBytesPerFile?: number;
  /** Sources the running config polls; defaults to the workspace.toml list. */
  configuredSources?: () => ConfiguredSource[];
  /** Jobs waiting in the worker's supervisor (embedded dashboard only), shown under Queued. */
  supervisorQueuedJobs?: () => QueuedJobSnapshot[];
}

interface Stores {
  runs: RunStore;
  state: WorkerState;
  queue: WebhookQueue;
}

/** Retry metadata embedded in a run-detail response. */
export interface RunRetryInfo {
  eligible: boolean;
  /**
   * How the retry dispatches: `task` forces the task key through the CLI
   * (`devintern <TASK> --force`), `automation` re-runs the automation that
   * produced the run (its markdown stem is not a tracker key), and `injected`
   * re-queues the ad-hoc `worker add` row so the retry can resume the branch
   * and report the interrupted attempt recorded.
   */
  kind?: RetryKind;
  reason?: string;
  /** Recent dashboard retries of this run, most recent first. */
  audit: RunRetryAuditEntry[];
}

/** A log entry extended with the latest matching run, when one exists. */
export interface EnrichedLogEntry extends LogEntry {
  runId?: number;
  runStatus?: RunStatus;
}

/** A harness log extended with the attempt metadata of the run that produced it. */
export interface RunHarnessLogFile extends HarnessLogFile {
  /** 1-based attempt number of the producing run, when its row still exists. */
  attempt?: number;
}

/** Pending/running counts for one durable work queue. */
export interface QueueStatusCounts {
  pending: number;
  running: number;
}

/** Every durable queue the worker may be waiting on, as served by `GET /api/worker`. */
export interface WorkerQueueStats {
  /** Relay/webhook deliveries awaiting or inside the normal poll loop. */
  pending: number;
  processing: number;
  failed: number;
  /** Ad-hoc tasks enqueued by `devintern worker add`. */
  injected: QueueStatusCounts;
  /** Retries scheduled by the dashboard's Retry action. */
  retries: QueueStatusCounts;
}

/** Worker liveness as reported by `GET /api/worker`. */
export type WorkerLiveness = "running" | "stopped" | "unknown";

export interface WorkerStatusView {
  status: WorkerLiveness;
  pid?: number;
  startedAt?: string;
  /** Lock file the status was read from; absent when undeterminable. */
  lockFile?: string;
  reason?: "pid-namespace"; // `unknown` because the lock owner is in another PID namespace
  /** Additive: how the last worker ended (clean stop or failed start), when stopped. */
  lastExit?: WorkerLastExitView;
}

export type { AgentPrView, OpenAgentPrView } from "./dashboard-agent-prs";
export type { DashboardAutomationView } from "./dashboard-automation-view";

/**
 * Lazily opened read-only view over the worker's SQLite database.
 *
 * Stores are opened on first successful access and cached; while the database
 * file does not exist yet, every read returns an empty state and the next
 * request retries (the worker may create the file at any moment).
 */
export class DashboardData {
  readonly dbPath: string;
  readonly queueDbPath: string;
  readonly workingDir: string;
  readonly workspaceDir: string;
  readonly retryMode: "spawn" | "schedule";
  private readonly logDirs: string[];
  private readonly maxLogBytesPerFile: number | undefined;
  private stores: Stores | null = null;
  private readonly scheduleSnapshot: () => ScheduleSnapshot | null;
  /** Lazy read-write connection for the retry audit trail. */
  private retryAuditStore: RunRetryAuditStore | null = null;
  /** Lazy read-write connection for scheduled retries (schedule mode). */
  private scheduledRetryStore: ScheduledRetryStore | null = null;
  /** Lazy read-write connection for ad-hoc (`worker add`) rows. */
  private injectedTaskStore: InjectedTaskStore | null = null;
  /** Lazy read-only connection for eligibility checks (GETs must not create). */
  private injectedTaskReadStore: InjectedTaskStore | null = null;
  /**
   * Task keys with a dashboard-triggered retry in flight (task key → claimed
   * at). The spawned CLI needs a moment to create its run row, so claims are
   * held until the TTL lapses rather than released with the HTTP response.
   */
  private inflightRetries = new Map<string, number>();
  private inflightRetryTtlMs: number;
  /**
   * Automation ids with a dashboard-triggered manual run in flight (same
   * TTL rationale as {@linkcode inflightRetries}).
   */
  private inflightAutomationRuns = new Map<string, number>();
  private inflightAutomationTtlMs: number;
  /** Automation listing/triggering; lazily defaults to the standalone spawn path. */
  private automationActions: DashboardAutomationActions | null = null;
  private automationActionsOverride?: DashboardAutomationActions;
  private readonly supervisorQueuedJobs: () => QueuedJobSnapshot[];
  private readonly configuredSources: () => ConfiguredSource[];

  constructor(options: DashboardDataOptions = {}) {
    this.workingDir = options.workingDir ?? process.cwd();
    this.workspaceDir = options.workspaceDir ?? resolveWorkspaceDir();
    this.dbPath = options.dbPath ?? resolveDashboardHistoryDbPath();
    this.queueDbPath = options.queueDbPath ?? options.dbPath ?? resolveDashboardQueueDbPath();
    this.scheduleSnapshot = options.scheduleSnapshot ?? (() => null);
    this.retryMode = options.retryMode ?? "spawn";
    this.inflightRetryTtlMs = options.inflightRetryTtlMs ?? INFLIGHT_RETRY_TTL_MS;
    this.inflightAutomationTtlMs = options.inflightAutomationTtlMs ?? INFLIGHT_RETRY_TTL_MS;
    this.automationActionsOverride = options.automationActions;
    this.supervisorQueuedJobs = options.supervisorQueuedJobs ?? (() => []);
    this.configuredSources =
      options.configuredSources ?? createCachedWorkspaceSourcesLoader(this.workspaceDir);
    if (options.logDirs !== undefined) {
      // Explicit dirs keep tests hermetic; the workspace home is not probed.
      this.logDirs = options.logDirs;
    } else {
      const dirs = [this.workingDir];
      const workspaceDir = this.workspaceDir;
      if (!dirs.includes(workspaceDir)) {
        // Standalone `devintern dashboard` often runs outside the workspace
        // home where the daemon's service definition drops its capture files.
        dirs.push(workspaceDir);
      }
      this.logDirs = dirs;
    }
    this.maxLogBytesPerFile = options.maxLogBytesPerFile;
  }

  /** Open (or reuse) the read-only stores; null while the DB file is missing. */
  private ensureStores(): Stores | null {
    if (this.stores) {
      return this.stores;
    }
    try {
      this.stores = {
        runs: new RunStore(this.dbPath, { readonly: true }),
        state: new WorkerState(this.dbPath, { readonly: true }),
        queue: new WebhookQueue({ dbPath: this.dbPath, readonly: true }),
      };
      return this.stores;
    } catch {
      return null;
    }
  }

  /** Run a store read, mapping missing-DB/missing-table errors to a fallback. */
  private read<T>(fallback: T, query: (stores: Stores) => T): T {
    const stores = this.ensureStores();
    if (!stores) {
      return fallback;
    }
    try {
      return query(stores);
    } catch {
      // Table missing (DB created by an older version) or transient error.
      return fallback;
    }
  }

  /** Whether the database file has been opened successfully. */
  get dbMissing(): boolean {
    return this.ensureStores() === null;
  }

  /**
   * Whether the durable queue database is absent. The history DB and queue DB
   * can differ, so the UI must not claim "no database yet" while a workspace
   * DB is actively recording ad-hoc/retry work.
   */
  get queueDbMissing(): boolean {
    if (resolve(this.queueDbPath) === resolve(this.dbPath)) {
      return this.dbMissing;
    }
    return !existsSync(this.queueDbPath);
  }

  /**
   * List runs for `/api/runs`.
   *
   * Task descriptions are stripped here: they are polled every few seconds
   * and would multiply the payload dozens of times; run detail serves them.
   */
  listRuns(filter: {
    taskKey?: string;
    status?: RunStatus;
    origin?: RunOrigin;
    automationId?: string;
    outcomeClass?: RunOutcomeClass;
    limit: number;
    offset: number;
  }): { runs: RunRecord[]; total: number } {
    return this.read({ runs: [], total: 0 }, (stores) => ({
      runs: stores.runs.listRuns(filter).map((run) => ({ ...run, taskDescription: undefined })),
      total: stores.runs.countFilteredRuns(filter),
    }));
  }

  /** All unfinished runs plus a bounded recent history, without per-run queries. */
  getTaskActivity(): { runs: RunRecord[]; recentLimit: number } {
    return this.read({ runs: [], recentLimit: 100 }, (stores) => {
      const active = stores.runs.listRuns({ status: "in_progress", limit: -1 });
      const recent = stores.runs.listRuns({ limit: 100 });
      const runs = [...new Map([...active, ...recent].map((run) => [run.id, run])).values()];
      return {
        runs: runs.map((run) => ({
          ...run,
          taskTitle: deriveTaskTitle(run.taskDescription),
          taskDescription: undefined,
        })),
        recentLimit: 100,
      };
    });
  }

  getRunDetail(id: number): { run: RunRecord; stages: RunStageRecord[] } | null {
    return this.read(null, (stores) => {
      const run = stores.runs.getRun(id);
      if (!run) {
        return null;
      }
      return { run, stages: stores.runs.listStages(id) };
    });
  }

  /**
   * Harness execution logs attributed to a run, newest first. A log matches by
   * run id or by the run's task key, so executions that started before the run
   * row existed (or outside a run context) still associate with the ticket.
   *
   * Each log carries its producing run's attempt number so the dashboard can
   * group transcripts from earlier attempts of the same ticket.
   *
   * @param runId - Run id
   */
  listRunHarnessLogs(runId: number): RunHarnessLogFile[] {
    const run = this.read<RunRecord | null>(null, (stores) => stores.runs.getRun(runId));
    if (!run) {
      return [];
    }
    // Resolve each producing run once; logs can outlive their run row.
    const attempts = new Map<number, number | undefined>();
    const dir = harnessLogsDir(this.workspaceDir);
    return listHarnessLogs({ runId, taskKey: run.taskKey }, dir).map((file) => {
      const id = file.runId;
      if (id === undefined) {
        return file;
      }
      if (!attempts.has(id)) {
        attempts.set(
          id,
          this.read<RunRecord | null>(null, (stores) => stores.runs.getRun(id))?.attempt,
        );
      }
      return { ...file, attempt: attempts.get(id) };
    });
  }

  /**
   * Read one harness log's tail, only when it belongs to the given run.
   *
   * @param runId - Run id
   * @param name - Log filename (path components are rejected)
   */
  readRunHarnessLog(runId: number, name: string): HarnessLogContent | null {
    const match = this.listRunHarnessLogs(runId).find((file) => file.name === name);
    if (!match) {
      return null;
    }
    return readHarnessLogContent(name, { dir: harnessLogsDir(this.workspaceDir) });
  }

  /** Registered immutable outputs belonging to this exact attempt. */
  listRunArtifacts(runId: number): TaskArtifactFile[] {
    return listRunArtifacts(this.dbPath, runId);
  }

  /** Artifact IDs are scoped to their recorded run, including runs without a task key. */
  readRunArtifact(runId: number, id: string): TaskArtifactContent | null {
    return readRunArtifact(this.dbPath, runId, id);
  }

  /** Eligibility plus audit history for a run's retry action. */
  getRetryInfo(runId: number): RunRetryInfo | null {
    const detail = this.getRunDetail(runId);
    if (!detail) {
      return null;
    }
    const eligibility = resolveRetryEligibility(this, detail.run);
    return {
      eligible: eligibility.eligible,
      kind: eligibility.kind,
      reason: eligibility.reason,
      audit: this.getRetryAuditStore().listForRun(runId),
    };
  }

  /** True while a dashboard-triggered retry for the task is in flight. */
  hasInflightRetry(taskKey: string): boolean {
    this.pruneInflightRetries();
    return this.inflightRetries.has(taskKey);
  }

  getRetryAuditStore(): RunRetryAuditStore {
    if (!this.retryAuditStore) {
      this.retryAuditStore = new RunRetryAuditStore(this.dbPath);
    }
    return this.retryAuditStore;
  }

  /** Store backing the schedule mode of the retry action. */
  getScheduledRetryStore(): ScheduledRetryStore {
    if (!this.scheduledRetryStore) {
      this.scheduledRetryStore = new ScheduledRetryStore(this.queueDbPath);
    }
    return this.scheduledRetryStore;
  }

  /** Store backing the ad-hoc retry action; rows live in the durable queue DB. */
  getInjectedTaskStore(): InjectedTaskStore {
    if (!this.injectedTaskStore) {
      this.injectedTaskStore = new InjectedTaskStore(this.queueDbPath);
    }
    return this.injectedTaskStore;
  }

  /**
   * Read-only view of the ad-hoc queue, used by GET eligibility checks.
   *
   * Opening the read-write store here would create `<workspace>/state/queue.db`
   * (and its schema) merely by viewing a run, violating the dashboard's
   * read-only GET contract.
   */
  getInjectedTaskReadStore(): InjectedTaskStore {
    if (!this.injectedTaskReadStore) {
      this.injectedTaskReadStore = new InjectedTaskStore(this.queueDbPath, { readonly: true });
    }
    return this.injectedTaskReadStore;
  }

  /** Claim the retry slot for a task; false when one is already held. */
  claimRetry(taskKey: string): boolean {
    this.pruneInflightRetries();
    if (this.inflightRetries.has(taskKey)) {
      return false;
    }
    this.inflightRetries.set(taskKey, Date.now());
    return true;
  }

  private pruneInflightRetries(now = Date.now()): void {
    for (const [taskKey, claimedAt] of this.inflightRetries) {
      if (now - claimedAt > this.inflightRetryTtlMs) {
        this.inflightRetries.delete(taskKey);
      }
    }
    for (const [automationId, claimedAt] of this.inflightAutomationRuns) {
      if (now - claimedAt > this.inflightAutomationTtlMs) {
        this.inflightAutomationRuns.delete(automationId);
      }
    }
  }

  /** Automation listing/triggering, defaulting to the standalone spawn path. */
  getAutomationActions(): DashboardAutomationActions {
    if (!this.automationActions) {
      // Automations live in workspace.toml and run through the fleet pipeline:
      // the worker passes its scheduler, a standalone dashboard a read-only
      // workspace catalog. Without either there is nothing to serve.
      this.automationActions = this.automationActionsOverride ?? EMPTY_AUTOMATION_ACTIONS;
    }
    return this.automationActions;
  }

  /**
   * Dashboard catalog of configured automations with their schedule state and
   * most recent run (any origin) — the "Run now" view's backing data.
   */
  getAutomations(): DashboardAutomationView[] {
    let statuses: AutomationScheduleStatus[];
    try {
      statuses = this.getAutomationActions().list();
    } catch {
      return [];
    }
    return statuses.map((status) => {
      const filter = { ...scheduledJobRunFilter(status), limit: 1, offset: 0 };
      const lastRun = this.read(undefined, (stores) => stores.runs.listRuns(filter)[0]);
      return toAutomationView(status, lastRun);
    });
  }

  /** Jobs waiting in the worker's supervisor; empty for a standalone dashboard. */
  getSupervisorQueuedJobs(): QueuedJobSnapshot[] {
    try {
      return this.supervisorQueuedJobs();
    } catch {
      return [];
    }
  }

  /** Health of each configured automation source; never throws. */
  getSources(): DashboardSourcesResult {
    // Source health lives in the workspace (or fleet) database with liveness and
    // the queue; a standalone `devintern dashboard` uses a different run-history db.
    return readConfiguredSourceHealth(this.queueDbPath, this.configuredSources);
  }

  /** True while a dashboard-triggered manual run for the automation is starting. */
  hasInflightAutomationRun(automationId: string): boolean {
    this.pruneInflightRetries();
    return this.inflightAutomationRuns.has(automationId);
  }

  /** Claim the manual-run slot for an automation; false when one is already held. */
  claimAutomationRun(automationId: string): boolean {
    this.pruneInflightRetries();
    if (this.inflightAutomationRuns.has(automationId)) {
      return false;
    }
    this.inflightAutomationRuns.set(automationId, Date.now());
    return true;
  }

  /** Give the manual-run slot back (the trigger failed; retry immediately). */
  releaseAutomationRun(automationId: string): void {
    this.inflightAutomationRuns.delete(automationId);
  }

  getStats(windowMs: number | null, timeZone?: string): DashboardStats | null {
    return this.read(null, (stores) => readStats(stores.runs, stores.state, windowMs, timeZone));
  }

  getQueueStats(): WorkerQueueStats {
    return {
      ...readDashboardRelayStats(this.dbPath, this.queueDbPath),
      injected: readDashboardQueueStatuses(this.queueDbPath, "injected_tasks"),
      retries: readDashboardQueueStatuses(this.queueDbPath, "scheduled_retries"),
    };
  }

  getAgentPrCounts(): { open: number; closed: number } {
    return this.read({ open: 0, closed: 0 }, (stores) => stores.state.countAgentPrs());
  }

  /**
   * Open agent-created pull and merge requests (`GET /api/agent-prs`).
   * Ticket links are frozen in the registry by the worker at PR-creation
   * time (from the tracker configured then), so they survive tracker
   * switches and stay correct even when this dashboard process runs
   * without tracker configuration.
   */
  getOpenAgentPrs(): AgentPrView[] {
    return this.read([], (stores) =>
      toAgentPrViews(stores.state.listOpenAgentChangeRequests(), stores.runs),
    );
  }

  /**
   * Agent-created PRs the worker saw merged, most recently merged first
   * (`GET /api/agent-prs?state=merged`). Only merges observed after the
   * registry started recording them are listed.
   *
   * @param limit - Maximum PRs returned
   */
  getMergedAgentPrs(limit: number = DEFAULT_MERGED_PR_LIMIT): AgentPrView[] {
    return this.read([], (stores) =>
      toAgentPrViews(stores.state.listMergedAgentChangeRequests(limit), stores.runs),
    );
  }

  getCursors(): Cursor[] {
    return this.read([], (stores) => stores.state.listCursors());
  }

  /** Working-window status from the worker process, or null when disabled. */
  getScheduleSnapshot(): ScheduleSnapshot | null {
    try {
      return this.scheduleSnapshot();
    } catch {
      return null;
    }
  }

  /**
   * Tail the worker's capture files and link entries to their latest run.
   * File reads are bounded (see `readWorkerLogs`); a missing DB only skips
   * the run enrichment, never breaks the response.
   */
  getWorkerLogs(
    filter: { limit?: number; level?: WorkerLogLevel | "all" } = {},
  ): WorkerLogsResult & {
    entries: EnrichedLogEntry[];
  } {
    const result = readWorkerLogs({
      dirs: this.logDirs,
      limit: filter.limit,
      level: filter.level,
      maxBytesPerFile: this.maxLogBytesPerFile,
    });
    const keys = [
      ...new Set(result.entries.flatMap((entry) => (entry.taskKey ? [entry.taskKey] : []))),
    ];
    // One batched lookup for all keys (see RunStore.latestRunBy) —
    // per-key queries here would mean up to MAX_LOG_LIMIT queries per poll.
    const runsByKey = this.read<Map<string, { id: number; status: RunStatus | undefined }>>(
      new Map(),
      (stores) => {
        const latest = stores.runs.latestRunBy("task_key", keys);
        const trimmed = new Map<string, { id: number; status: RunStatus | undefined }>();
        for (const [key, run] of latest) {
          trimmed.set(key, { id: run.id, status: run.status });
        }
        return trimmed;
      },
    );
    if (runsByKey.size === 0) {
      return { ...result, entries: result.entries };
    }
    return {
      ...result,
      entries: result.entries.map((entry): EnrichedLogEntry => {
        const linkedRun = entry.taskKey ? runsByKey.get(entry.taskKey) : undefined;
        if (!linkedRun) {
          return entry;
        }
        return { ...entry, runId: linkedRun.id, runStatus: linkedRun.status };
      }),
    };
  }

  /** Close the underlying SQLite connections (tests, shutdown). */
  close(): void {
    if (this.stores) {
      this.stores.runs.close();
      this.stores.state.close();
      this.stores.queue.close();
      this.stores = null;
    }
    this.retryAuditStore?.close();
    this.retryAuditStore = null;
    this.scheduledRetryStore?.close();
    this.scheduledRetryStore = null;
    this.injectedTaskStore?.close();
    this.injectedTaskStore = null;
    this.injectedTaskReadStore?.close();
    this.injectedTaskReadStore = null;
  }
}

function badRequest(message: string): ApiResponse {
  return { status: 400, body: { error: message } };
}

function conflict(message: string): ApiResponse {
  return { status: 409, body: { error: message } };
}

/** No-automation bridge for dashboards without a workspace automation catalog. */
const EMPTY_AUTOMATION_ACTIONS: DashboardAutomationActions = {
  list: () => [],
  trigger: async () => ({ ok: false, reason: "no automations are configured" }),
};

/**
 * Injectable collaborators for {@link handleRetryRun}, so tests can fake the
 * audit actor and spawned process.
 */
export interface RetryHandlerDeps {
  /** Resolve an optional audit identity; loopback access is the security boundary. */
  resolveActor?: (workingDir: string) => Promise<RetryActor | null>;
  /** Start the CLI retry flow for a task. */
  spawn?: (taskKey: string, workingDir: string) => SpawnedRetryProcess;
  /** Re-run the automation that produced the run (automation-run retries). */
  trigger?: (automationId: string) => Promise<ManualTriggerOutcome>;
}

/** How long a triggered retry blocks further retries of the same task. */
const INFLIGHT_RETRY_TTL_MS = 60_000;

/** Resolve an ad-hoc row, treating an unreadable/missing store as "no row". */
function findInjectedTask(data: DashboardData, taskKey: string): InjectedTask | null {
  try {
    return data.getInjectedTaskReadStore().getByTaskKey(taskKey);
  } catch {
    return null;
  }
}

/**
 * Retry eligibility with the ad-hoc queue row resolved.
 *
 * An ad-hoc run whose row was pruned (or is still pending/running) cannot be
 * re-queued, so the UI gets the concrete reason instead of a Retry button that
 * would fail at POST time.
 *
 * @param data - Dashboard data source (owns the injected-task store)
 * @param run - Run whose retry eligibility is being rendered
 */
function resolveRetryEligibility(data: DashboardData, run: RunRecord): RetryEligibility {
  const eligibility = isRunRetriable(run);
  if (eligibility.kind !== "injected" || !run.taskKey) {
    return eligibility;
  }
  const task = findInjectedTask(data, run.taskKey);
  if (!task) {
    return {
      eligible: false,
      reason: `the ad-hoc queue row for ${run.taskKey} is gone; re-dispatch it with \`devintern worker add\``,
    };
  }
  if (task.status === "pending" || task.status === "running") {
    return {
      eligible: false,
      reason: `ad-hoc task ${run.taskKey} is already ${task.status} (task #${task.id})`,
    };
  }
  if (task.status === "cancelled") {
    return {
      eligible: false,
      reason: `ad-hoc task ${run.taskKey} was cancelled; a cancelled task cannot be re-queued, enqueue it again instead`,
    };
  }
  return eligibility;
}

/**
 * `POST /api/runs/:id/retry` — re-run this run's task.
 *
 * Safeguards, in order:
 * 1. the run must exist,
 * 2. it must be eligible (failed/escalated/abandoned with a task key),
 * 3. no other retry may be in flight for the task (dashboard or worker — an
 *    `in_progress` run for the same task key also blocks).
 *
 * The action is run-type specific:
 * - Task runs re-invoke the CLI with the tracker key. Two execution modes, picked by the server
 *   options: `schedule` (workspace worker) inserts a `pending` row into the `scheduled_retries`
 *   table which the worker drains through the normal fleet pipeline (routing, per-repo worktree,
 *   env, repo lock) with `--force`; `spawn` (standalone dashboard, default) spawns `devintern
 *   <TASK> --force` as a detached subprocess.
 * - Automation runs re-trigger the automation that produced them (the exact "Run now" pipeline with
 *   the same overlap safeguards). Their `taskKey` is the markdown occurrence file's stem — not a
 *   tracker key — so forcing it would only 404 against the tracker.
 * - Ad-hoc runs (`origin: "local"`) re-queue their durable `injected_tasks` row under the same key,
 *   which the worker's injected-task acquirer drains on its next poll. The row keeps its branch
 *   name, so session pickup can resume the interrupted attempt instead of starting a second
 *   branch/PR.
 *
 * Returns 202 once the retry is queued; the new attempt then shows up in the run list.
 *
 * @param data - Dashboard data source (also owns the in-flight guard)
 * @param idParam - Raw id path segment
 * @param deps - Injected collaborator overrides (tests)
 */
export async function handleRetryRun(
  data: DashboardData,
  idParam: string,
  deps: RetryHandlerDeps = {},
): Promise<ApiResponse> {
  const id = parseInt(idParam, 10);
  if (!Number.isFinite(id) || String(id) !== idParam) {
    return badRequest("run id must be an integer");
  }

  const detail = data.getRunDetail(id);
  if (!detail) {
    return { status: 404, body: { error: `run ${id} not found` } };
  }
  const run = detail.run;

  const eligibility = resolveRetryEligibility(data, run);
  if (!eligibility.eligible) {
    return conflict(`not retriable: ${eligibility.reason ?? "unknown reason"}`);
  }

  const actor = await deps.resolveActor?.(data.workingDir);
  const actorLabel = actor?.email ?? "local-dashboard";

  // Automation runs: re-run the automation (its taskKey is only the markdown
  // occurrence file's stem and must never be forced as a tracker key).
  if (eligibility.kind === "automation" && run.automationId) {
    return retryAutomationRun(data, run, id, actorLabel, deps.trigger);
  }

  if (!run.taskKey) {
    return conflict(`not retriable: ${eligibility.reason ?? "unknown reason"}`);
  }
  const taskKey = run.taskKey;

  // A live run blocks every kind of retry (recorded once the worker picks it up).
  const activeRun = data
    .listRuns({ taskKey, limit: MAX_LIMIT, offset: 0 })
    .runs.find(
      (candidate) =>
        candidate.status === "in_progress" &&
        candidate.id !== run.id &&
        candidate.team === run.team,
    );
  if (activeRun) {
    return conflict(
      `${taskKey} already has a run in progress (run ${activeRun.id}); wait for it to finish`,
    );
  }

  // Ad-hoc runs: re-queue the durable injected row under the same key. Forcing
  // a `local-…` key through the CLI would 404 against the tracker, and a fresh
  // `worker add` would start a new branch instead of resuming this attempt.
  if (eligibility.kind === "injected") {
    return retryInjectedRun(data, id, taskKey, actorLabel);
  }

  // Concurrent retries: another dashboard retry for this task.
  if (data.retryMode === "schedule") {
    if (data.getScheduledRetryStore().hasActive(taskKey, run.team)) {
      return conflict(`a retry of ${taskKey} is already scheduled or running`);
    }
  } else if (data.hasInflightRetry(taskKey)) {
    return conflict(`a retry of ${taskKey} was just triggered and is starting`);
  }

  if (data.retryMode === "schedule") {
    const store = data.getScheduledRetryStore();
    const scheduled = store.schedule({
      taskKey,
      runId: id,
      team: run.team,
      repo: run.repo,
      actor: actorLabel,
    });
    if (!scheduled.scheduled) {
      return conflict(`a retry of ${taskKey} is already scheduled or running`);
    }
    data.getRetryAuditStore().record({
      runId: id,
      taskKey,
      actor: actorLabel,
      action: "scheduled",
      message: "queued for the worker",
    });
    return {
      status: 202,
      body: {
        status: "scheduled",
        runId: id,
        taskKey,
      },
    };
  }

  if (!data.claimRetry(taskKey)) {
    return conflict(`a retry of ${taskKey} was just triggered and is starting`);
  }

  let spawned: SpawnedRetryProcess;
  try {
    spawned = deps.spawn
      ? deps.spawn(taskKey, data.workingDir)
      : spawnCliForceRetry({ taskKey, workingDir: data.workingDir });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    data.getRetryAuditStore().record({
      runId: id,
      taskKey,
      actor: actorLabel,
      action: "failed",
      message,
    });
    return { status: 500, body: { error: `could not start the retry: ${message}` } };
  }

  data.getRetryAuditStore().record({
    runId: id,
    taskKey,
    actor: actorLabel,
    action: "triggered",
    command: spawned.command,
    pid: spawned.pid,
  });

  return {
    status: 202,
    body: {
      status: "triggered",
      runId: id,
      taskKey,
      pid: spawned.pid,
      command: spawned.command,
    },
  };
}

/**
 * Re-queue the durable `injected_tasks` row behind an ad-hoc run.
 *
 * The row keeps its `task_key`, so the retried run targets the same
 * `feature/local-<slug>` branch the interrupted attempt recorded and session
 * pickup can hand the prior report to the next agent. Nothing is spawned here:
 * the workspace worker's injected-task acquirer drains the row on its next
 * poll, exactly like a fresh `worker add`.
 *
 * @param data - Dashboard data source (owns the injected-task and audit stores)
 * @param runId - The retried run's id (audit anchor)
 * @param taskKey - Ad-hoc key (`local-…`) naming the row and its branch
 * @param actorLabel - Audit identity for the trail
 */
function retryInjectedRun(
  data: DashboardData,
  runId: number,
  taskKey: string,
  actorLabel: string,
): ApiResponse {
  const store = data.getInjectedTaskStore();
  const task = store.getByTaskKey(taskKey);
  if (!task) {
    return conflict(
      `not retriable: the ad-hoc queue row for ${taskKey} is gone; re-dispatch it with \`devintern worker add\``,
    );
  }
  if (task.status === "pending" || task.status === "running") {
    return conflict(`ad-hoc task ${taskKey} is already ${task.status} (task #${task.id})`);
  }
  if (task.status === "cancelled") {
    return conflict(
      `ad-hoc task ${taskKey} was cancelled; a cancelled task cannot be re-queued, enqueue it again instead`,
    );
  }
  // Re-queueing force-removes the worktree the surviving child is working in.
  if (interruptedChildStillRunning(task)) {
    return conflict(injectedChildStillRunningMessage(taskKey, task.childPid!));
  }
  const revived = store.requeueSettled(taskKey);
  if (!revived) {
    return conflict(`ad-hoc task ${taskKey} moved on; reload the run and try again`);
  }
  data.getRetryAuditStore().record({
    runId,
    taskKey,
    actor: actorLabel,
    action: "scheduled",
    message: "re-queued the interrupted ad-hoc task (resumes its branch)",
  });
  return { status: 202, body: { status: "scheduled", runId, taskKey } };
}

/**
 * Re-run the automation behind a retriable automation run — the same
 * safeguards as the dashboard's "Run now" trigger (configured, no run in
 * progress, spawn-mode debounce), with the retry audit trail recording it.
 *
 * @param data - Dashboard data source (owns the in-flight automation guard)
 * @param run - The terminal automation run being retried
 * @param runId - The retried run's id (audit anchor)
 * @param actorLabel - Audit identity for the trail
 * @param triggerOverride - Test-only trigger override
 */
async function retryAutomationRun(
  data: DashboardData,
  run: RunRecord,
  runId: number,
  actorLabel: string,
  triggerOverride?: (automationId: string) => Promise<ManualTriggerOutcome>,
): Promise<ApiResponse> {
  const automationId = run.automationId as string;
  if (!data.getAutomations().some((item) => item.id === automationId)) {
    return {
      status: 404,
      body: { error: `automation "${automationId}" not found; re-enable it in the config first` },
    };
  }

  const activeRun = data.listRuns({ automationId, status: "in_progress", limit: 1, offset: 0 })
    .runs[0];
  if (activeRun) {
    return conflict(
      `automation "${automationId}" already has a run in progress (run ${activeRun.id}); wait for it to finish`,
    );
  }

  if (data.retryMode === "spawn" && !data.claimAutomationRun(automationId)) {
    return conflict(`a manual run of "${automationId}" was just triggered and is starting`);
  }

  const trigger = triggerOverride ?? ((id: string) => data.getAutomationActions().trigger(id));
  let outcome: ManualTriggerOutcome;
  try {
    outcome = await trigger(automationId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    data.releaseAutomationRun(automationId);
    data.getRetryAuditStore().record({
      runId,
      taskKey: run.taskKey,
      actor: actorLabel,
      action: "failed",
      message: `automation re-run: ${message}`,
    });
    return { status: 500, body: { error: `could not start the automation re-run: ${message}` } };
  }
  if (!outcome.ok) {
    data.releaseAutomationRun(automationId);
    return conflict(outcome.reason);
  }

  data.getRetryAuditStore().record({
    runId,
    taskKey: run.taskKey,
    actor: actorLabel,
    action: "triggered",
    message: `re-ran automation "${automationId}"`,
  });

  return {
    status: 202,
    body: {
      status: "triggered",
      runId,
      automationId,
    },
  };
}

/**
 * Injectable collaborators for {@link handleRunAutomation}, so tests can fake
 * the optional audit identity and manual-run trigger.
 */
export interface AutomationRunDeps {
  /** Resolve an optional audit identity; loopback access is the security boundary. */
  resolveActor?: (workingDir: string) => Promise<RetryActor | null>;
  /** Start one manual run of the automation. */
  trigger?: (automationId: string) => Promise<ManualTriggerOutcome>;
}

/**
 * `GET /api/automations` — configured scheduled automations with their
 * schedule state, next occurrence, and most recent run.
 *
 * @param data - Dashboard data source
 */
export function handleAutomations(data: DashboardData): ApiResponse {
  return { status: 200, body: { automations: data.getAutomations() } };
}

/**
 * `POST /api/automations/:id/run` — dashboard "Run now": trigger one manual
 * run of a scheduled automation through the same pipeline a scheduled run
 * uses (worker-embedded dashboard) or the standalone spawn path.
 *
 * Safeguards, in order:
 * 1. the automation must be configured,
 * 2. the automation must be enabled — a disabled automation is refused with
 *    a message instead of silently running,
 * 4. no run of the automation may be in progress (dashboard or worker), and
 *    a second rapid trigger is debounced by an in-flight claim,
 * 5. the trigger itself re-validates overlap (schedule lease, busy repo) and
 *    surfaces the reason on refusal.
 *
 * Returns 202 once the run started; it then shows up in the run list with
 * origin `manual` and the automation's id.
 *
 * @param data - Dashboard data source (owns the in-flight guard)
 * @param idParam - Raw automation id path segment
 * @param deps - Injected collaborator overrides (tests)
 */
export async function handleRunAutomation(
  data: DashboardData,
  idParam: string,
  deps: AutomationRunDeps = {},
): Promise<ApiResponse> {
  let automationId: string;
  try {
    automationId = decodeURIComponent(idParam).trim();
  } catch {
    return badRequest("invalid automation id");
  }
  if (!automationId) {
    return badRequest("automation id is required");
  }

  const automations = data.getAutomations();
  const automation = automations.find((item) => item.id === automationId);
  if (!automation) {
    return { status: 404, body: { error: `automation "${automationId}" not found` } };
  }

  if (!automation.enabled) {
    return conflict(`automation "${automationId}" is disabled; enable it in the config first`);
  }

  const active = { ...automation.runFilter, status: "in_progress" as const, limit: 1, offset: 0 };
  const activeRun = data.listRuns(active).runs[0];
  if (activeRun) {
    return conflict(
      `automation "${automationId}" already has a run in progress (run ${activeRun.id}); wait for it to finish`,
    );
  }

  // Spawn mode debounces repeat triggers until the TTL lapses (the CLI needs a
  // moment to create its run row); embedded dashboards use the schedule lease.
  if (data.retryMode === "spawn" && !data.claimAutomationRun(automationId)) {
    return conflict(`a manual run of "${automationId}" was just triggered and is starting`);
  }

  const trigger = deps.trigger ?? ((id: string) => data.getAutomationActions().trigger(id));
  let outcome: ManualTriggerOutcome;
  try {
    outcome = await trigger(automationId);
  } catch (error) {
    data.releaseAutomationRun(automationId);
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not start the run: ${message}` } };
  }
  if (!outcome.ok) {
    data.releaseAutomationRun(automationId);
    return conflict(outcome.reason);
  }

  return {
    status: 202,
    body: {
      status: "triggered",
      automationId,
    },
  };
}

/**
 * `GET /api/runs` — paginated run list with optional filters.
 *
 * @param data - Dashboard data source
 * @param params - Query params: `limit`, `offset`, `status`, `origin`, `taskKey`,
 *   `automationId`, `outcomeClass`
 */
export function handleRuns(data: DashboardData, params: URLSearchParams): ApiResponse {
  const rawLimit = params.get("limit");
  const rawOffset = params.get("offset");
  const limit = rawLimit === null ? DEFAULT_LIMIT : parseInt(rawLimit, 10);
  const offset = rawOffset === null ? 0 : parseInt(rawOffset, 10);
  if (!Number.isFinite(limit) || limit < 1 || limit > MAX_LIMIT) {
    return badRequest(`limit must be between 1 and ${MAX_LIMIT}`);
  }
  if (!Number.isFinite(offset) || offset < 0) {
    return badRequest("offset must be a non-negative integer");
  }
  const status = params.get("status") ?? undefined;
  if (status !== undefined && !RUN_STATUSES.includes(status as RunStatus)) {
    return badRequest(`status must be one of: ${RUN_STATUSES.join(", ")}`);
  }
  const origin = params.get("origin") ?? undefined;
  if (origin !== undefined && !RUN_ORIGINS.includes(origin as RunOrigin)) {
    return badRequest(`origin must be one of: ${RUN_ORIGINS.join(", ")}`);
  }

  const outcomeClass = params.get("outcomeClass") ?? undefined;
  if (outcomeClass !== undefined && !isRunOutcomeClass(outcomeClass)) {
    return badRequest(`outcomeClass must be one of: ${RUN_OUTCOME_CLASSES.join(", ")}`);
  }

  const result = data.listRuns({
    taskKey: params.get("taskKey") ?? undefined,
    status: status as RunStatus | undefined,
    origin: origin as RunOrigin | undefined,
    ...(outcomeClass ? { outcomeClass } : {}),
    automationId: params.get("automationId") ?? undefined,
    limit,
    offset,
  });
  return { status: 200, body: result };
}

/**
 * `GET /api/runs/:id` — a run with its stages in insertion order and its
 * retry action metadata (eligibility + audit trail).
 *
 * @param data - Dashboard data source
 * @param idParam - Raw id path segment
 */
export function handleRunDetail(data: DashboardData, idParam: string): ApiResponse {
  const id = parseInt(idParam, 10);
  if (!Number.isFinite(id) || String(id) !== idParam) {
    return badRequest("run id must be an integer");
  }
  const detail = data.getRunDetail(id);
  if (!detail) {
    return { status: 404, body: { error: `run ${id} not found` } };
  }
  const eligibility = resolveRetryEligibility(data, detail.run);
  const retry: RunRetryInfo = {
    eligible: eligibility.eligible,
    kind: eligibility.kind,
    reason: eligibility.reason,
    audit: data.getRetryAuditStore().listForRun(id),
  };
  return {
    status: 200,
    body: {
      run: detail.run,
      stages: detail.stages,
      retry,
      harnessLogs: data.listRunHarnessLogs(id),
      artifacts: data.listRunArtifacts(id),
      lineage: readRunLineage(data.dbPath, data.queueDbPath, detail.run),
      blocks: readTaskDependents(data.dbPath, data.queueDbPath, detail.run.taskKey),
    },
  };
}

/**
 * `GET /api/runs/:id/harness-logs` — the harness log list for a run, newest
 * first. Same data the run-detail response embeds in its `harnessLogs` field.
 *
 * @param data - Dashboard data source
 * @param idParam - Raw run id path segment
 */
export function handleRunHarnessLogs(data: DashboardData, idParam: string): ApiResponse {
  const id = parseInt(idParam, 10);
  if (!Number.isFinite(id) || String(id) !== idParam) {
    return badRequest("run id must be an integer");
  }
  return { status: 200, body: { harnessLogs: data.listRunHarnessLogs(id) } };
}

/**
 * `GET /api/runs/:id/harness-logs/:name` — the redacted tail of one harness
 * execution log, scoped to the run it belongs to.
 *
 * @param data - Dashboard data source
 * @param idParam - Raw run id path segment
 * @param nameParam - Log filename (path components are rejected)
 */
export function handleRunHarnessLog(
  data: DashboardData,
  idParam: string,
  nameParam: string,
): ApiResponse {
  const id = parseInt(idParam, 10);
  if (!Number.isFinite(id) || String(id) !== idParam) {
    return badRequest("run id must be an integer");
  }
  let name: string;
  try {
    name = decodeURIComponent(nameParam);
  } catch {
    return badRequest("invalid log name");
  }
  const content = data.readRunHarnessLog(id, name);
  if (!content) return { status: 404, body: { error: "harness log not found" } };
  return { status: 200, body: content };
}

/**
 * `GET /api/runs/:id/artifacts` — the task artifact list for a run, sorted by
 * relative path. Same data the run-detail response embeds in `artifacts`.
 *
 * @param data - Dashboard data source
 * @param idParam - Raw run id path segment
 */
export function handleRunArtifacts(data: DashboardData, idParam: string): ApiResponse {
  const id = parseInt(idParam, 10);
  if (!Number.isFinite(id) || String(id) !== idParam) {
    return badRequest("run id must be an integer");
  }
  if (!data.getRunDetail(id)) return { status: 404, body: { error: "run not found" } };
  return { status: 200, body: { artifacts: data.listRunArtifacts(id) } };
}

/**
 * `GET /api/runs/:id/artifacts/:name` — the redacted content of one task
 * artifact, scoped to the run it belongs to.
 *
 * @param data - Dashboard data source
 * @param idParam - Raw run id path segment
 * @param nameParam - Artifact relative path (path traversal is rejected)
 */
export function handleRunArtifact(
  data: DashboardData,
  idParam: string,
  nameParam: string,
): ApiResponse {
  const id = parseInt(idParam, 10);
  if (!Number.isFinite(id) || String(id) !== idParam) {
    return badRequest("run id must be an integer");
  }
  let name: string;
  try {
    name = decodeURIComponent(nameParam);
  } catch {
    return badRequest("invalid artifact name");
  }
  const content = data.readRunArtifact(id, name);
  if (!content) return { status: 404, body: { error: "artifact not found" } };
  return { status: 200, body: content };
}

/**
 * `GET /api/stats` — aggregate run statistics over a time window.
 *
 * @param data - Dashboard data source
 * @param params - `window` (7d | 30d | 90d | all, default 30d); `tz` (IANA zone, default host)
 */
export function handleStats(data: DashboardData, params: URLSearchParams): ApiResponse {
  const window = params.get("window") ?? "30d";
  if (!(window in STATS_WINDOWS)) {
    return badRequest(`window must be one of: ${Object.keys(STATS_WINDOWS).join(", ")}`);
  }
  const timeZone = params.get("tz") || hostTimeZone();
  if (!isValidTimeZone(timeZone)) {
    return badRequest(`tz must be an IANA timezone (got ${JSON.stringify(timeZone)})`);
  }
  const stats = data.getStats(STATS_WINDOWS[window] ?? null, timeZone);
  return { status: 200, body: { window, hostTimeZone: hostTimeZone(), stats } };
}

/**
 * Resolve worker liveness from the workspace lock (`<workspace>/.worker.lock`).
 *
 * `stopped` when the lock's pid is dead. No readable lock means `unknown`, as
 * does a lock from another PID namespace with a fresh heartbeat (read inside a
 * sandbox), which also reports `reason: "pid-namespace"`. Without a lock, a
 * lifecycle record (clean stop, failed start) makes it `stopped` + `lastExit`.
 *
 * @param workspaceDir - Workspace home holding the worker lock
 */
export function resolveWorkerStatus(
  workspaceDir: string = resolveWorkspaceDir(),
): WorkerStatusView {
  const lock = LockManager.readLockStatus(workspaceDir, WORKER_LOCK_FILE);
  const record = readWorkerLifecycle(workspaceDir);
  if (!lock) {
    if (!record) return { status: "unknown" };
    const lastExit = lastExitView(record);
    return { status: "stopped", ...(lastExit ? { lastExit } : {}) };
  }
  const unknown = lock.running === "unknown";
  const lastExit = lock.running === false ? stoppedWorkerExit(record, lock.startedAt) : undefined;
  return {
    status: unknown ? "unknown" : lock.running ? "running" : "stopped",
    pid: lock.pid,
    startedAt: lock.startedAt,
    lockFile: lock.path,
    ...(unknown ? { reason: "pid-namespace" as const } : {}),
    ...(lastExit ? { lastExit } : {}),
  };
}

/**
 * `GET /api/worker` — worker liveness, queue counts, agent PRs, poll cursors,
 * and automation source health.
 *
 * @param data - Dashboard data source
 * @param serverPid - Pid of the process serving this dashboard over HTTP.
 *   Only the HTTP route passes it; the `worker status` CLI runs this handler
 *   in its own process, where no dashboard server pid exists, so it omits it.
 */
export function handleWorkerStatus(data: DashboardData, serverPid?: number): ApiResponse {
  const sources = data.getSources();
  return {
    status: 200,
    body: {
      worker: resolveWorkerStatus(data.workspaceDir),
      // Additive, HTTP route only: pid of the process serving this dashboard.
      // Equals `worker.pid` only for the worker's in-process dashboard
      // (`worker doctor` relies on it).
      ...(serverPid !== undefined ? { serverPid } : {}),
      queue: data.getQueueStats(),
      agentPrs: data.getAgentPrCounts(),
      schedule: data.getScheduleSnapshot(),
      cursors: data.getCursors().map((cursor) => ({
        source: cursor.source,
        cursorValue: cursor.cursorValue,
        updatedAt: cursor.updatedAt,
      })),
      dbPath: data.dbPath,
      dbMissing: data.dbMissing,
      queueDbPath: data.queueDbPath,
      queueDbMissing: data.queueDbMissing,
      // Additive: this workspace's relay worker identity (null without one).
      relay: relayWorkerView(data.workspaceDir),
      // Additive: configured automation source health (empty on read errors).
      sources: sources.sources,
      ...(sources.error !== undefined ? { sourcesError: sources.error } : {}),
      // Additive, only when present: tasks whose agent CLI failed to start.
      ...withAgentStartFailures(data.dbPath),
      // Additive, only when a per-day cap is configured: today's usage.
      ...withDailyCap(data.workspaceDir, data.dbPath),
    },
  };
}

/**
 * `GET /api/agent-prs` — agent-created PRs with GitHub links.
 *
 * Default (`state=open`): open PRs. The registry is reconciled with GitHub by
 * the worker's review polling, so PRs merged or closed outside the worker drop
 * out within one poll cycle. `state=merged`: PRs the worker saw merged, most
 * recently merged first, bounded by `limit`.
 *
 * @param data - Dashboard data source
 * @param params - Query params: `state` (open | merged, default open) and
 *                 `limit` (merged only, 1..500, default 50)
 */
export function handleAgentPrs(
  data: DashboardData,
  params: URLSearchParams = new URLSearchParams(),
): ApiResponse {
  const query = parseAgentPrsQuery(params);
  if ("error" in query) return badRequest(query.error);
  const prs = query.state === "open" ? data.getOpenAgentPrs() : data.getMergedAgentPrs(query.limit);
  return { status: 200, body: { prs } };
}

/**
 * `GET /api/logs` — the most recent worker log entries, tailed from the
 * capture files with an entry-count bound.
 *
 * @param data - Dashboard data source
 * @param params - `limit` (1..1000, default 500); `level` (all | info | warn | error, default all)
 */
export function handleLogs(data: DashboardData, params: URLSearchParams): ApiResponse {
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? DEFAULT_LOG_LIMIT : parseInt(rawLimit, 10);
  if (!Number.isFinite(limit) || limit < 1 || limit > MAX_LOG_LIMIT) {
    return badRequest(`limit must be between 1 and ${MAX_LOG_LIMIT}`);
  }
  const rawLevel = params.get("level") ?? "all";
  if (!LOG_LEVELS.includes(rawLevel as WorkerLogLevel | "all")) {
    return badRequest(`level must be one of: ${LOG_LEVELS.join(", ")}`);
  }
  return {
    status: 200,
    body: data.getWorkerLogs({ limit, level: rawLevel as WorkerLogLevel | "all" }),
  };
}
