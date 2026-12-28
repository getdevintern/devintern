/**
 * Dashboard data source
 *
 * `DashboardData` owns the dashboard's connections to the worker's local state
 * (SQLite run records, agent PRs, cursors, queue counts, retry/audit stores,
 * tailed worker capture files) and the in-flight guards for retries and manual
 * automation runs. Reads degrade to an empty state while the database is
 * missing or predates a table. The HTTP handlers in `dashboard-api.ts` and its
 * sibling modules turn these reads into API responses.
 */

import { existsSync } from "fs";
import { resolve } from "path";

import type { AutomationScheduleStatus, DashboardAutomationActions } from "../automation/acquirer";
import { RunStore } from "../state/run-recorder";
import type { RunOrigin, RunRecord, RunStageRecord, RunStatus } from "../state/run-recorder";
import type { AgentUsageBreakdown } from "../state/run-agent-usage-breakdown";
import type { RunOutcomeClass } from "../state/run-outcome";
import { InjectedTaskStore } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import type { ScheduleSnapshot } from "../worker/schedule";
import type { QueuedJobSnapshot } from "../worker/supervisor";
import { isRunRetriable, RunRetryAuditStore, ScheduledRetryStore } from "../state/run-retry";
import type { RetryEligibility, RetryKind } from "../state/run-retry";
import { resolveRetryResults } from "../state/run-retry-results";
import type { RunRetryAuditEntryWithResult } from "../state/run-retry-results";
import { readWorkerLogs } from "./worker-logs";
import type { LogEntry, WorkerLogLevel, WorkerLogsResult } from "./worker-logs";
import { harnessLogsDir, listHarnessLogs, readHarnessLogContent } from "./harness-logs";
import type { HarnessLogContent, HarnessLogFile } from "./harness-logs";
import { listRunArtifacts, readRunArtifact } from "./task-artifacts";
import type { TaskArtifactContent, TaskArtifactFile } from "./task-artifacts";
import { WebhookQueue } from "../state/webhook-queue";
import { resolveWorkspaceDir } from "../workspace/paths";
import {
  readDashboardQueueStatuses,
  readDashboardRelayStats,
  resolveDashboardHistoryDbPath,
  resolveDashboardQueueDbPath,
} from "./dashboard-db";
import { WorkerState } from "../state/worker-state";
import type { Cursor, AgentPr } from "../state/worker-state";
import {
  DEFAULT_MERGED_PR_LIMIT,
  MAX_MERGED_PR_LIMIT,
  toAgentPrViews,
} from "./dashboard-agent-prs";
import type { AgentPrView } from "./dashboard-agent-prs";
import { agentPrTitles } from "./agent-pr-titles";
import { toAgentPrSummary } from "./dashboard-agent-pr-summary";
import type { AgentPrSummary } from "./dashboard-agent-pr-summary";
import type { AgentPrIdentity } from "./dashboard-pr-diff";
import { prState, toRunPrView } from "./dashboard-run-pr";
import type { RunPrView } from "./dashboard-run-pr";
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

/** No-automation bridge for dashboards without a workspace automation catalog. */
const EMPTY_AUTOMATION_ACTIONS: DashboardAutomationActions = {
  list: () => [],
  trigger: async () => ({ ok: false, reason: "no automations are configured" }),
};

/** How long a triggered retry blocks further retries of the same task. */
const INFLIGHT_RETRY_TTL_MS = 60_000;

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

/** A run in a polled list: a short title stands in for the full task description. */
type RunListItem = RunRecord & { taskTitle?: string };

function toRunListItem(run: RunRecord): RunListItem {
  return { ...run, taskTitle: deriveTaskTitle(run.taskDescription), taskDescription: undefined };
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
  /**
   * Recent dashboard retries of this run, most recent first, each with the
   * run it produced once that run has started.
   */
  audit: RunRetryAuditEntryWithResult[];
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
   * A short title derived from the description takes their place.
   */
  listRuns(filter: {
    taskKey?: string;
    status?: RunStatus;
    origin?: RunOrigin;
    automationId?: string;
    outcomeClass?: RunOutcomeClass;
    proposalId?: string;
    search?: string;
    limit: number;
    offset: number;
  }): { runs: RunListItem[]; total: number } {
    return this.read({ runs: [], total: 0 }, (stores) => ({
      runs: stores.runs.listRuns(filter).map(toRunListItem),
      total: stores.runs.countFilteredRuns(filter),
    }));
  }

  /** All unfinished runs plus a bounded recent history, without per-run queries. */
  getTaskActivity(): { runs: RunListItem[]; recentLimit: number } {
    return this.read({ runs: [], recentLimit: 100 }, (stores) => {
      const active = stores.runs.listRuns({ status: "in_progress", limit: -1 });
      const recent = stores.runs.listRuns({ limit: 100 });
      const runs = [...new Map([...active, ...recent].map((run) => [run.id, run])).values()];
      return {
        runs: runs.map(toRunListItem),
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

  /** Agent time and tokens of one run; undefined when they cannot be read. */
  getRunAgentUsage(runId: number): AgentUsageBreakdown | undefined {
    return this.read<AgentUsageBreakdown | undefined>(undefined, (stores) =>
      stores.runs.agentUsageBreakdown({ runId }),
    );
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
    return detail ? this.retryInfoFor(detail.run) : null;
  }

  /** Retry info for a loaded run; each audit entry carries the run it produced. */
  retryInfoFor(run: RunRecord): RunRetryInfo {
    const eligibility = resolveRetryEligibility(this, run);
    return {
      eligible: eligibility.eligible,
      kind: eligibility.kind,
      reason: eligibility.reason,
      audit: resolveRetryResults(run, this.getRetryAuditStore().listForRun(run.id), (filter) =>
        this.read([], (stores) => stores.runs.listRuns(filter)),
      ),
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
      const filter = { ...scheduledJobRunFilter(status), trial: false, limit: 1, offset: 0 };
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
      toAgentPrViews(stores.state.listOpenAgentChangeRequests(), stores.runs, this.workspaceDir),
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
      toAgentPrViews(
        stores.state.listMergedAgentChangeRequests(limit),
        stores.runs,
        this.workspaceDir,
      ),
    );
  }

  /**
   * One listed (open or merged) PR by its identity, or null. `instance` is only needed when
   * two code hosts hold the same project path and number.
   */
  findAgentPr(wanted: AgentPrIdentity): AgentPr | null {
    const repo = wanted.repo.toLowerCase();
    return this.read(null, (stores) => {
      const listed = [
        ...stores.state.listOpenAgentChangeRequests(),
        ...stores.state.listMergedAgentChangeRequests(MAX_MERGED_PR_LIMIT),
      ];
      const found = listed.find(
        (pr) =>
          pr.changeNumber === wanted.number &&
          pr.provider === wanted.provider &&
          pr.projectPath.toLowerCase() === repo &&
          (wanted.instance === null || pr.instanceUrl === wanted.instance),
      );
      return found ?? null;
    });
  }

  /**
   * Title, state, and latest run of one registered PR, or null when unknown.
   * Unlike {@link findAgentPr} this also covers PRs closed without merging, so
   * an open diff page can say so.
   */
  getAgentPrSummary(wanted: AgentPrIdentity): AgentPrSummary | null {
    const pr =
      this.findAgentPr(wanted) ??
      this.read(null, (stores) => stores.state.findAgentChangeRequest(wanted) ?? null);
    if (!pr) return null;
    return this.read(null, (stores) => {
      const [view] = toAgentPrViews([pr], stores.runs, this.workspaceDir);
      return view ? toAgentPrSummary(view, prState(pr)) : null;
    });
  }

  /** The registered agent PR a run is about; undefined when unknown or unreadable. */
  getRunPr(run: Pick<RunRecord, "prUrl">): RunPrView | undefined {
    const { prUrl } = run;
    if (!prUrl) return undefined;
    const pr = this.read(undefined, (stores) => stores.state.findAgentChangeRequestByUrl(prUrl));
    if (!pr) return undefined;
    const title = this.read(undefined, (stores) =>
      agentPrTitles([pr], stores.runs, this.workspaceDir).get(pr.webUrl),
    );
    const listed = this.findAgentPr({
      provider: pr.provider,
      repo: pr.projectPath,
      number: pr.changeNumber,
      instance: pr.instanceUrl,
    });
    return toRunPrView(pr, { title, diffAvailable: listed !== null });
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
export function resolveRetryEligibility(data: DashboardData, run: RunRecord): RetryEligibility {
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
  return eligibility;
}
