/**
 * Types mirroring the read-only JSON API served by `devintern dashboard`
 * (packages/code/src/lib/dashboard-api.ts), plus a polling fetch hook.
 * Overview, workspace, and automation activity types live in `api-overview.ts`,
 * `api-workspace.ts`, and `api-automations.ts`.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { AutomationActivity, AutomationDeferral } from "@/lib/api-automations";
import type { RunActivity, StatsShipped } from "@/lib/api-stats";
import type { RunSuggestion } from "./api-suggestions";

export type { RunActivity } from "@/lib/api-stats";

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
  | "deferred"
  | "escalated"
  | "abandoned";

export interface RunRecord {
  id: number;
  origin: RunOrigin;
  automationId?: string;
  ticketKey?: string;
  ticketUrl?: string;
  taskDescription?: string;
  /** Short plain-text preview on the activity board. */
  taskTitle?: string;
  taskKey?: string;
  tracker?: string;
  harness?: string;
  branch?: string;
  repo?: string;
  prNumber?: number;
  prUrl?: string;
  status: RunStatus;
  outcomeReason?: string;
  /** 1-based attempt number of this run for its task. */
  attempt?: number;
  step?: string;
  stepStartedAt?: number;
  stepActive?: boolean;
  startedAt: number;
  finishedAt?: number;
  /** Whose problem a non-successful run was (unset for successes and old runs). */
  outcomeClass?: RunOutcomeClass;
  /** Stage or step that failed (`verify`, `publish`, …). */
  failureStage?: string;
  /** Redacted one-line cause of the failing stage. */
  failureCause?: string;
  /** Where the run's unfinished work went. */
  workStatus?: RunWorkStatus;
  /** Branch (`saved`) or worktree path (`kept`). */
  workRef?: string;
}

/**
 * `review_hold`: a review or merge rule wants a human; `agent`: the agent
 * could not finish; `internal`: a DevIntern step failed; `environment`:
 * credentials, network, rate limits, or a missing tool.
 */
export type RunOutcomeClass = "review_hold" | "agent" | "internal" | "environment";

export type RunWorkStatus = "saved" | "kept" | "discarded" | "none";

/** Outcome stages carry the run's terminal status (escalated, deferred, …). */
export type StageStatus =
  | "succeeded"
  | "failed"
  | "skipped"
  | "deferred"
  | "escalated"
  | "abandoned";

export interface RunStageRecord {
  id: number;
  runId: number;
  stage:
    | "feasibility"
    | "implementation"
    | "verify"
    | "auto_review"
    | "change_request"
    | "delivery"
    | "outcome"
    | "defect_report";
  status: StageStatus;
  summary?: string;
  detail?: string;
  createdAt: number;
  /** When the stage's work began (absent on records from older workers). */
  startedAt?: number;
}

export interface TaskActivityResponse {
  runs: RunRecord[];
  recentLimit: number;
}

/** `/api/runs` URL for the most recent runs of one automation. */
export function automationRunsUrl(automationId: string, limit = 10): string {
  return scheduledJobRunsUrl({ automationId }, limit);
}

/** Run-list URL for one scheduled job's run filter. */
export function scheduledJobRunsUrl(filter: ScheduledJobRunFilter, limit = 10): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (filter.automationId) params.set("automationId", filter.automationId);
  if (filter.origin) params.set("origin", filter.origin);
  return `/api/runs?${params}`;
}

/** Whether a recorded run belongs to a scheduled job's run filter. */
export function runMatchesFilter(run: RunRecord, filter: ScheduledJobRunFilter): boolean {
  return (
    (!filter.automationId || run.automationId === filter.automationId) &&
    (!filter.origin || run.origin === filter.origin)
  );
}

export interface RunsResponse {
  runs: RunRecord[];
  total: number;
}

export interface RunDetailResponse {
  run: RunRecord;
  stages: RunStageRecord[];
  /** Retry action metadata for this run (eligibility + audit trail). */
  retry: RetryInfo;
  /** Per-execution harness transcripts attributed to this run, newest first. */
  harnessLogs: HarnessLogFile[];
  /** Task artifacts under the run's output directory, sorted by path. */
  artifacts: TaskArtifactFile[];
  /** Where this run came from and what it spawned (absent from older servers). */
  lineage?: RunLineage;
  /** Queued tasks waiting on this run's task (absent from older servers). */
  blocks?: TaskDependent[];
  /** Follow-ups the run's agent suggested (absent from older servers or when it gave none). */
  suggestions?: RunSuggestion[];
}

/** How a run relates to the run it was sourced from. */
export type LineageRelation = "delegated" | "follow_up";

/** The run this run was sourced from. */
export interface RunLineageParent {
  runId: number;
  origin: RunOrigin;
  status: RunStatus;
  relation: LineageRelation;
  automationId?: string;
  taskKey?: string;
  /** PR a follow-up run acts on. */
  prNumber?: number;
  prUrl?: string;
}

/** An ad-hoc task the run delegated with `devintern worker add`. */
export interface SpawnedDelegatedTask {
  kind: "delegated_task";
  id: number;
  taskKey: string;
  title?: string;
  status?: "pending" | "running" | "done" | "failed" | "cancelled";
  latestRunId?: number;
  latestRunStatus?: RunStatus;
  prNumber?: number;
  prUrl?: string;
}

/** A tracker ticket the run filed. */
export interface SpawnedTrackerIssue {
  kind: "tracker_issue";
  key: string;
  tracker?: string;
  url?: string;
  title?: string;
}

/** A later run on the PR this run opened. */
export interface SpawnedFollowUpRun {
  kind: "follow_up_run";
  runId: number;
  origin: RunOrigin;
  status: RunStatus;
  startedAt: number;
}

export type SpawnedWork = SpawnedDelegatedTask | SpawnedTrackerIssue | SpawnedFollowUpRun;

/** `lineage` of a run detail response. */
export interface RunLineage {
  parent: RunLineageParent | null;
  spawned: SpawnedWork[];
}

/** One durable agent-harness execution transcript under `logs/harness/`. */
export interface HarnessLogFile {
  name: string;
  size: number;
  modifiedAt: number;
  startedAt: number | null;
  origin: string;
  taskKey?: string;
  runId?: number;
  /** 1-based attempt number of the run that produced the log, when known. */
  attempt?: number;
  label?: string;
}

/** Redacted tail of a harness execution log. */
export interface HarnessLogContent {
  name: string;
  content: string;
  truncated: boolean;
  totalBytes: number;
}

/** One immutable registered output, owned by a run and a step execution. */
export interface TaskArtifactFile {
  id: string;
  key: string;
  name: string;
  title: string;
  kind: string;
  mediaType: string;
  step: string;
  iteration: number;
  commitSha?: string;
  createdAt: number;
  size: number;
  available: boolean;
  publication?: {
    status: "published" | "failed" | "skipped";
    commentUrl?: string;
    message?: string;
  };
  upload?: { status: "uploaded" | "failed"; message?: string; notice?: string };
}

export interface TaskArtifactContent {
  name: string;
  content: string | null;
  truncated: boolean;
  totalBytes: number;
}

/** One audited dashboard retry of a run. */
export interface RetryAuditEntry {
  id: number;
  runId: number;
  taskKey?: string;
  actor: string;
  action: "triggered" | "scheduled" | "failed";
  command?: string;
  pid?: number;
  message?: string;
  createdAt: number;
  /** The run this retry produced, once it has started (never set on `failed` entries). */
  resultRun?: RetryResultRun;
}

/** The run a dashboard retry produced, resolved from the run history. */
export interface RetryResultRun {
  id: number;
  status: RunStatus;
  outcomeReason?: string;
  startedAt: number;
}

/** Retry metadata embedded in a run-detail response. */
export interface RetryInfo {
  eligible: boolean;
  /**
   * How the retry dispatches: `task` forces the task key through the CLI,
   * `automation` re-runs the automation that produced the run, and `injected`
   * re-queues the ad-hoc `worker add` row so the branch and prior report are
   * resumed instead of starting over.
   */
  kind?: "task" | "automation" | "injected";
  reason?: string;
  /** Recent dashboard retries of this run, most recent first. */
  audit: RetryAuditEntry[];
}

/**
 * Trigger a retry of a run: the fleet worker drains it through the normal
 * pipeline (`schedule` mode) or the dashboard spawns `devintern <TASK>
 * --force` (`triggered`, standalone dashboard). Resolves with the parsed JSON
 * body regardless of status; callers should branch on `response.ok`.
 */
export async function triggerRunRetry(runId: number): Promise<{
  ok: boolean;
  body: { error?: string; status?: string; command?: string; pid?: number };
}> {
  const response = await fetch(`/api/runs/${runId}/retry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    status?: string;
    command?: string;
    pid?: number;
  };
  return { ok: response.ok, body };
}

/** One configured scheduled automation as served by `GET /api/automations`. */
export type ScheduledJobKind = "automation" | "estimation" | "conflict_resolution" | "auto_merge";

/** Which recorded runs belong to one scheduled job (`GET /api/runs` filters). */
export interface ScheduledJobRunFilter {
  automationId?: string;
  origin?: RunOrigin;
}

export interface AutomationSchedule {
  id: string;
  /**
   * Job type: a prompt automation, a story-point estimation sweep, or the
   * scheduled conflict-resolution window. Absent (older servers) = automation.
   */
  kind?: ScheduledJobKind;
  /** Display name when it differs from `id` (namespaced ids). */
  title?: string;
  enabled: boolean;
  /** Cron expression or interval as configured (`0 9 * * 1`, `6h`). */
  schedule?: string;
  repo?: string;
  /** The prompt executed per occurrence. */
  prompt: string;
  /** `prompt_file` as configured, when the prompt lives in a file. */
  promptFile?: string;
  /** Why the `prompt_file` could not be read; `prompt` is empty then. */
  promptError?: string;
  /** Whether occurrences open a pull request (opt-in; default off). */
  openPr?: boolean;
  /** Per-automation agent harness override; absent inherits the workspace agent. */
  harness?: string;
  /** Per-automation model override; absent keeps the harness default. */
  model?: string;
  /** Per-automation reasoning effort override; absent keeps the harness default. */
  effort?: string;
  /** Next scheduled occurrence (epoch ms). */
  nextDueAt?: number;
  /** Estimation sweeps: tracker query selecting the tickets to estimate. */
  query?: string;
  /** Estimation sweeps: `[[teams]]` name whose tracker the sweep uses. */
  team?: string;
  /** Recorded runs attributed to this job; absent (older servers) = `{ automationId: id }`. */
  runFilter?: ScheduledJobRunFilter;
  /** Most recent run of this automation (any origin). */
  lastRun?: RunRecord;
  /** Occurrence in flight on this worker, including one still waiting for a slot. */
  activity?: AutomationActivity;
  /**
   * Latest usage-limit deferral not yet followed by a started run: when the
   * harness limit resets (epoch ms) and which harness hit it.
   */
  deferral?: AutomationDeferral;
}

export interface AutomationsResponse {
  automations: AutomationSchedule[];
}

/**
 * Trigger a manual "Run now" execution of a scheduled automation. Resolves
 * with the parsed JSON body regardless of status; callers should branch on
 * `response.ok`.
 */
export async function triggerAutomation(automationId: string): Promise<{
  ok: boolean;
  body: { error?: string; status?: string };
}> {
  const response = await fetch(`/api/automations/${encodeURIComponent(automationId)}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  const body = (await response.json().catch(() => ({}))) as {
    error?: string;
    status?: string;
  };
  return { ok: response.ok, body };
}

export const TASKS_URL = "/api/tasks";

/** `POST /api/tasks` body: an ad-hoc task (equivalent of `devintern worker add`). */
export interface CreateTaskInput {
  repo: string;
  /** `[[teams]]` entry whose credentials the run uses; required when the repo is fixed to several. */
  team?: string;
  title: string;
  body: string;
  /** Dedupes a resubmission while the first task is pending/running. */
  idempotencyKey: string;
  /** Pin the run to this harness (no failover); omitted keeps the workspace agent. */
  harness?: string;
  /** Model name or identifier, passed to the harness as written. */
  model?: string;
  /** Reasoning effort, applied when the harness supports it. */
  effort?: string;
  /** Ad-hoc task keys (any repo in the workspace) this task waits on, like `worker add --after`. */
  after?: string[];
  /** `stacked` (`--stack`) or `merged` (`--wait-merge`); omitted uses `[defaults]`. */
  dependencyMode?: "stacked" | "merged";
  /** Files handed to the agent with the task. */
  attachments?: TaskAttachmentInput[];
  /** Run this task follows up on; the task is listed under that run's follow-ups. */
  parentRunId?: number;
  /** Suggestion of {@link parentRunId} this task delegates (marked delegated by the server). */
  suggestionId?: string;
}

/** One attached file, base64-encoded for the JSON body. */
export interface TaskAttachmentInput {
  name: string;
  contentBase64: string;
}

export const TASK_OPTIONS_URL = "/api/tasks/options";

/** `GET /api/tasks/options`: choices for the "New task" advanced options. */
export interface TaskOptionsResponse {
  harnesses: Array<{
    name: string;
    displayName: string;
    installed: boolean;
    supportsEffort: boolean;
  }>;
  defaultHarness: string;
  efforts: string[];
  limits: {
    maxAttachments: number;
    maxAttachmentBytes: number;
    maxAttachmentsTotalBytes: number;
  };
}

/** `POST /api/tasks` success body (same shape as `worker add --json`). */
export interface CreatedTask {
  id: number;
  taskKey: string;
  repo: string;
  status: string;
  deduplicated: boolean;
}

export type CreateTaskResult = { ok: true; task: CreatedTask } | { ok: false; error: string };

/** Parse the `POST /api/tasks` success body, or null when it has the wrong shape. */
export function parseCreatedTask(value: unknown): CreatedTask | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "number" ||
    typeof record.taskKey !== "string" ||
    typeof record.repo !== "string" ||
    typeof record.status !== "string" ||
    typeof record.deduplicated !== "boolean"
  ) {
    return null;
  }
  return {
    id: record.id,
    taskKey: record.taskKey,
    repo: record.repo,
    status: record.status,
    deduplicated: record.deduplicated,
  };
}

/**
 * Enqueue an ad-hoc task for the workspace worker. Same-origin JSON POST, so
 * it passes the dashboard's Origin/Content-Type guard on write requests.
 */
export async function createTask(input: CreateTaskInput): Promise<CreateTaskResult> {
  let response: Response;
  try {
    response = await fetch(TASKS_URL, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `HTTP ${response.status}`;
    return { ok: false, error };
  }
  const task = parseCreatedTask(body);
  return task ? { ok: true, task } : { ok: false, error: "unexpected response from the server" };
}

/** Outcome of `POST /api/tasks/:id/cancel` (same values as `worker cancel --json`). */
export type CancelTaskOutcome =
  | "cancelled"
  | "cancelling"
  | "already_cancelled"
  | "already_started"
  | "already_finished"
  | "not_running"
  | "not_found";

const CANCEL_OUTCOMES: readonly CancelTaskOutcome[] = [
  "cancelled",
  "cancelling",
  "already_cancelled",
  "already_started",
  "already_finished",
  "not_running",
  "not_found",
];

export type CancelTaskResult =
  | { ok: true; outcome: CancelTaskOutcome; message: string }
  | { ok: false; outcome?: CancelTaskOutcome; error: string };

/** URL of the cancel action for one ad-hoc task key. */
export function cancelTaskUrl(taskKey: string): string {
  return `${TASKS_URL}/${encodeURIComponent(taskKey)}/cancel`;
}

/** `POST /api/harnesses/:name/clear-limit` body. */
export interface ClearHarnessLimitResult {
  harness: string;
  cleared: boolean;
  untilMs?: number;
  workerRunning: boolean;
  activeHarness?: string;
  message: string;
}

/**
 * Clear (or set) one harness usage-limit window. The server routes the request
 * through the running worker when one holds the lock; otherwise only the
 * persisted window changes.
 */
export async function clearHarnessLimit(
  harness: string,
  options: { until?: string } = {},
): Promise<{ ok: true; result: ClearHarnessLimitResult } | { ok: false; error: string }> {
  let response: Response;
  try {
    response = await fetch(`/api/harnesses/${encodeURIComponent(harness)}/clear-limit`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options.until ? { until: options.until } : {}),
    });
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : `HTTP ${response.status}`;
    return { ok: false, error };
  }
  return { ok: true, result: body as ClearHarnessLimitResult };
}

/**
 * Cancel a pending ad-hoc task. Same-origin JSON POST, so it passes the
 * dashboard's Origin/Content-Type write guard. `ok` is true only when the
 * task ends up cancelled (now or earlier).
 */
export async function cancelTask(taskKey: string): Promise<CancelTaskResult> {
  let response: Response;
  try {
    response = await fetch(cancelTaskUrl(taskKey), {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
  }
  const body: unknown = await response.json().catch(() => null);
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const outcome = CANCEL_OUTCOMES.find((value) => value === record.outcome);
  const message = typeof record.message === "string" ? record.message : undefined;
  if (response.ok && outcome) {
    return { ok: true, outcome, message: message ?? `Cancelled ${taskKey}` };
  }
  const error =
    message ?? (typeof record.error === "string" ? record.error : `HTTP ${response.status}`);
  return { ok: false, outcome, error };
}

export interface StatsResponse {
  window: string;
  /** Worker host timezone (cron automations fire in this zone). */
  hostTimeZone?: string;
  stats: {
    totals: { runs: number; byStatus: Record<RunStatus, number> };
    /** Excludes `auto_merge` runs (gate verdicts); see `byOriginStatus.auto_merge`. */
    successRate: number | null;
    /** Excludes `auto_merge` runs (gate verdicts); see `byOriginStatus.auto_merge`. */
    escalationRate: number | null;
    /** Counts behind the rates. Absent from older workers. */
    rateBasis?: { terminal: number; succeeded: number; escalated: number };
    runsPerWeek: { weekStart: string; count: number }[];
    /** Agent PRs merged in the window. Absent from older workers. */
    mergedPrs?: number;
    /** Merged PRs per week: `runsPerWeek` buckets plus merge-only weeks. Absent from older workers. */
    mergedPrsPerWeek?: { weekStart: string; count: number }[];
    shipped?: StatsShipped; // Absent from older workers.
    medianDurationMs: number | null;
    byHarness: {
      harness: string;
      runs: number;
      succeeded: number;
      failed: number;
      escalated: number;
      medianDurationMs: number | null;
    }[];
    byOrigin: Record<RunOrigin, number>;
    /**
     * Failed runs a clean worker stop interrupted (resumed in a new run), left
     * out of the rates and harness rows. Absent from older workers.
     */
    interruptedByStop?: number;
    /** Terminal-status counts per origin. Absent from older workers. */
    byOriginStatus?: Record<
      RunOrigin,
      { succeeded: number; failed: number; escalated: number; abandoned: number }
    >;
    /** Absent from workers older than the activity heatmap. */
    activity?: RunActivity;
  } | null;
}

/** Working-window (quiet hours) status from the worker process. */
export interface ScheduleSnapshot {
  enabled: boolean;
  pickupAllowed: boolean;
  active: string[];
  blocked: string[];
  timezone: string;
  catchUpMissed: boolean;
  manualRequested: boolean;
  nextChange?: { at: number; kind: "open" | "close" };
}

export type WorkerLiveness = "running" | "stopped" | "unknown";

export interface WorkerStatus {
  status: WorkerLiveness;
  pid?: number;
  startedAt?: string;
  /** Lock file the status was read from; absent when it could not be determined. */
  lockFile?: string;
  /**
   * Why the status is `unknown` despite a lock file: the lock owner runs in
   * another PID namespace (e.g. the dashboard runs inside a sandbox), so its
   * pid cannot be verified from here.
   */
  reason?: "pid-namespace";
  /** A `worker restart --when-idle` is holding new work until jobs finish. */
  restartPending?: {
    state: "waiting" | "restarting";
    requestedAt: number;
    running: number;
    updatedAt: number;
  };
}

export interface WorkerResponse {
  worker: WorkerStatus;
  queue: {
    /** Relay/webhook deliveries awaiting or inside the normal poll loop. */
    pending: number;
    processing: number;
    failed: number;
    /** Ad-hoc tasks enqueued by `devintern worker add`. */
    injected: { pending: number; running: number };
    /** Retries scheduled by the dashboard's Retry action. */
    retries: { pending: number; running: number };
  };
  agentPrs: { open: number; closed: number };
  schedule?: ScheduleSnapshot | null;
  cursors: { source: string; cursorValue: string; updatedAt: number }[];
  dbPath: string;
  dbMissing: boolean;
  queueDbPath: string;
  /** Whether the durable queue database file is absent. */
  queueDbMissing: boolean;
  /**
   * Health of each automation source in the current config. Absent from
   * older servers; empty (with {@link sourcesError}) when it could not be read.
   */
  sources?: SourceHealth[];
  sourcesError?: string;
  /** Today's usage against the per-day run caps; absent when no cap is configured. */
  dailyCap?: DailyCapStatus;
}

/**
 * Per-day run caps (`[workspace.execution] max_runs_per_day` /
 * `max_agent_minutes_per_day`), mirroring the server's `DailyCapStatus`.
 */
export interface DailyCapStatus {
  /** Jobs started today. */
  runs: number;
  /** Agent wall-clock minutes spent today, rounded down. */
  agentMinutes: number;
  /** Local midnight that started the day (epoch ms). */
  dayStart: number;
  /** Next local midnight, when the counts reset (epoch ms). */
  resetsAt: number;
  maxRunsPerDay?: number;
  maxAgentMinutesPerDay?: number;
  /** Why new jobs wait, when a cap is reached; absent otherwise. */
  reached?: string;
}

/** Outcome of the most recent read of an automation source. */
export type SourceHealthStatus = "ok" | "unreadable" | "rate-limited" | "auth-failed";

/** One automation source (an error monitor today) as served by `GET /api/sources`. */
export interface SourceHealth {
  provider: string;
  sourceId: string;
  status: SourceHealthStatus;
  /** Epoch ms of the most recent read attempt. */
  checkedAt: number;
  lastSuccessAt?: number | null;
  consecutiveFailures: number;
  message?: string | null;
  /** When rate-limited, epoch ms after which the worker reads again. */
  retryAfterAt?: number | null;
}

export interface SourcesResponse {
  sources: SourceHealth[];
}

/** Where a queued item came from. */
export type QueuedWorkKind = "ad-hoc" | "retry" | "webhook" | "automation" | "pr-job" | "tracker";

/** Where a dependency stands; `unknown` when nothing is recorded for its key (e.g. pruned). */
export type TaskLinkStatus = "pending" | "running" | "done" | "failed" | "cancelled" | "unknown";

/** A dependency key resolved to where it can be opened and retried. */
export interface TaskLink {
  key: string;
  status: TaskLinkStatus;
  /** Repo of the dependency's ad-hoc task, when it is one. */
  repo?: string;
  /** Queue only: the mode the dependent evaluates it in (`merged` across repos). */
  mode?: "merged" | "stacked";
  latestRunId?: number;
  latestRunStatus?: RunStatus;
  /** Queued-work item id while the dependency itself waits in the queue. */
  queuedItemId?: string;
  /** Set when `POST /api/runs/<latestRunId>/retry` would re-run it: how it dispatches. */
  retryKind?: NonNullable<RetryInfo["kind"]>;
}

/** A queued task waiting on a run's task (`blocks` of `GET /api/runs/:id`). */
export type TaskDependent = {
  key: string;
  title: string;
  queuedItemId: string;
  latestRunId?: number;
} & Pick<QueuedWorkItem, "dependencyState" | "dependencyReason">;

/** One pending item from `GET /api/queue`; running rows are active work instead. */
export interface QueuedWorkItem {
  /** Stable across polls: `<kind>:<row id>`. */
  id: string;
  kind: QueuedWorkKind;
  title: string;
  taskKey?: string;
  repo?: string;
  actor?: string;
  createdAt: number;
  /** Earliest pickup time while backing off after a deferral. */
  notBefore?: number;
  deferCount?: number;
  message?: string;
  /** Ad-hoc: accepted edits while the task was pending. */
  editCount?: number;
  /** Ad-hoc: a running task has a cancellation in flight. */
  cancelling?: boolean;
  /** Ad-hoc prompt body, clipped server-side. */
  body?: string;
  bodyTruncated?: boolean;
  /** Retry: the run being retried. */
  runId?: number;
  eventType?: string;
  prNumber?: number;
  prUrl?: string;
  attempts?: number;
  lastError?: string;
  /** Automation: the scheduled job waiting for a slot. */
  automationId?: string;
  /** PR job: worker job kind (`conflict`, `auto_merge`, `review`, `ci_fix`). */
  jobKind?: string;
  /** PR job: blocked by another job on the same PR, the per-repo limit, the global limit, or host memory. */
  waitingOn?: "exclusive" | "repo" | "global" | "memory" | "daily-cap";
  /** PR job: when waiting on `memory`, the worker's detailed host-memory reason. */
  blockReason?: string;
  /** Ad-hoc / tracker: task keys this task depends on (tracker: its native blockers). */
  dependsOn?: string[];
  /** Ad-hoc / tracker: `merged` (wait for merges) or `stacked` (branch from one unmerged dependency). */
  dependencyMode?: "merged" | "stacked";
  /** Ad-hoc / tracker: `waiting` or `blocked` on a dependency; unset once claimable. */
  dependencyState?: "waiting" | "blocked";
  /** Ad-hoc / tracker: why, naming the dependency. */
  dependencyReason?: string;
  /** Ad-hoc / tracker: the dependency a stacked claim branched from. */
  stackedOn?: string;
  /** `dependsOn` (then `stackedOn`) resolved server-side; absent on older servers. */
  dependencyLinks?: TaskLink[];
  /** Tracker: the tracker the ticket was polled from. */
  tracker?: string;
  /** Tracker: the team that polled it. */
  team?: string;
}

/** A recently cancelled ad-hoc task (audit trail; it will not run). */
export interface CancelledTaskItem {
  id: string;
  taskKey: string;
  title: string;
  repo: string;
  createdAt: number;
  cancelledAt?: number;
  /** `cli` (`devintern worker cancel`) or `dashboard`. */
  cancelledBy?: "cli" | "dashboard";
  cancelReason?: string;
  /** Edits accepted while the task was pending. */
  editCount?: number;
}

export interface QueuedWorkResponse {
  /** Pending items in the order they become claimable. */
  items: QueuedWorkItem[];
  /** Every pending item, including any beyond the listed ones. */
  total: number;
  /** Most recently cancelled ad-hoc tasks, newest first (absent on older servers). */
  cancelled?: CancelledTaskItem[];
}

/** One agent-created PR (registry rows reconciled with GitHub by the worker). */
export type WorkerLogLevel = "info" | "warn" | "error";

export type LogStream = "out" | "err";

export interface LogEntry {
  index: number;
  timestamp: number | null;
  level: WorkerLogLevel;
  stream: LogStream;
  message: string;
  taskKey?: string | null;
  runId?: number;
  runStatus?: RunStatus;
}

export interface LogSourceInfo {
  path: string;
  stream: LogStream;
  exists: boolean;
  totalBytes: number;
  readBytes: number;
  truncated: boolean;
  error: string;
}

export interface LogsResponse {
  available: boolean;
  entries: LogEntry[];
  sources: LogSourceInfo[];
  truncated: boolean;
}

/** Dashboard API endpoints for the overview and workspace screens. */
export const OVERVIEW_URL = "/api/overview";
export const WORKSPACE_URL = "/api/workspace";

export interface PollState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

/**
 * Window event fired after the queue changed from this tab (a cancel), so
 * every poll that shows queue contents or counts re-fetches at once instead
 * of waiting for its next interval.
 */
export const QUEUE_CHANGED_EVENT = "devintern:queue-changed";

/** Tell every listening poll that the queue changed. */
export function notifyQueueChanged(): void {
  // `window.Event`, not the global, so the event belongs to the same realm as `window`.
  if (typeof window !== "undefined") window.dispatchEvent(new window.Event(QUEUE_CHANGED_EVENT));
}

export interface PollOptions {
  /** Window event that triggers an immediate re-fetch. */
  refreshOn?: string;
}

/**
 * Fetch a JSON endpoint now and on an interval, pausing while the tab is
 * hidden. Stale responses (superseded by a newer request) are discarded.
 */
export function usePoll<T>(
  url: string,
  intervalMs = 5000,
  options: PollOptions = {},
): PollState<T> {
  const { refreshOn } = options;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const requestSeq = useRef(0);

  const load = useCallback(() => {
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    fetch(url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `HTTP ${response.status}`);
        }
        return (await response.json()) as T;
      })
      .then((payload) => {
        if (seq === requestSeq.current) {
          setData(payload);
          setError(null);
          setLoading(false);
        }
      })
      .catch((cause: unknown) => {
        if (seq === requestSeq.current && !controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setLoading(false);
        }
      });
    return controller;
  }, [url]);

  useEffect(() => {
    setLoading(true);
    let controller = load();
    const timer = setInterval(() => {
      if (!document.hidden) {
        controller.abort();
        controller = load();
      }
    }, intervalMs);
    const onRefresh = () => {
      controller.abort();
      controller = load();
    };
    if (refreshOn) window.addEventListener(refreshOn, onRefresh);
    return () => {
      clearInterval(timer);
      if (refreshOn) window.removeEventListener(refreshOn, onRefresh);
      controller.abort();
      requestSeq.current += 1; // invalidate in-flight handlers
    };
  }, [load, intervalMs, refreshOn]);

  return { data, error, loading, refresh: () => void load() };
}
