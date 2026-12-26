/**
 * Queued (not yet started) work for the dashboard's Overview: ad-hoc tasks
 * from `devintern worker add`, dashboard-scheduled retries, webhook
 * deliveries the worker has persisted but not picked up, automation
 * occurrences waiting for a free slot (they have no run row until admitted),
 * PR jobs (review replies, conflict resolution, CI fixes, auto-merge
 * checks) waiting in the worker's supervisor for a slot or for their PR,
 * claimed tasks the supervisor is still holding (daily cap, host memory or
 * disk, concurrency), and polled tracker tickets held back by their native
 * blockers or by `max_open_prs`.
 *
 * Rows that are already running are deliberately left out: they own a run
 * row and show up under "Active work" instead. The exceptions are a claimed
 * task the supervisor has not admitted yet (it has no run row), and a running
 * ad-hoc row with a cancellation in flight, listed so the queue shows the
 * "cancelling" progress the operator just asked for. Every reader here follows
 * the dashboard's read-only GET contract (see `dashboard-db.ts`): a missing
 * file or table degrades to an empty list and nothing is ever created.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { resolve } from "path";

import type { InjectedTask } from "../state/injected-tasks";
import { readOpenPrHolds } from "../state/open-pr-holds";
import { readTrackerDependencyWaits } from "../state/tracker-dependencies";
import { listOpenUsageLimitWaits } from "../state/usage-limit-waits";
import { readConfiguredHarnessQuotaReservePercent } from "../worker/harness-quota-config";
import type { OpenUsageLimitWait } from "../state/usage-limit-waits";
import type { TrackerDependencyWait } from "../state/tracker-dependencies";
import type { RunRecord } from "../state/run-recorder";
import { configureSqliteConnection } from "../state/sqlite";
import { WebhookQueue } from "../state/webhook-queue";
import type { WebhookEvent } from "../state/webhook-queue";
import type { ApiResponse, DashboardData } from "./dashboard-api";
import type { AutomationTrigger } from "../automation/acquirer";
import type { DashboardAutomationView } from "./dashboard-automation-view";
import type { JobKind, QueuedJobSnapshot, QueuedJobWaitReason } from "../worker/supervisor";
import {
  supervisorJobToQueuedItem,
  withHeldTasks,
  withSupervisorDailyCap,
} from "./queued-supervisor-jobs";
import { withOpenPrHolds } from "./open-pr-limit-status";
import { deriveTaskTitle } from "./task-title";
import { readAgentStartFailures } from "./agent-start-health";
import type { AgentStartFailureView } from "./agent-start-health";
import { resolveTaskLinks, withTaskLinkDatabases } from "./task-links";
import type { TaskLink } from "./task-links";

/** Where a queued item came from. */
export type QueuedWorkKind =
  | "ad-hoc"
  | "retry"
  | "webhook"
  | "automation"
  | "pr-job"
  | "tracker"
  | "usage-limit";

/** One queued item as served by `GET /api/queue`. */
export interface QueuedWorkItem {
  /** Stable across polls: `<kind>:<row id>`. */
  id: string;
  kind: QueuedWorkKind;
  /** Human title: the ad-hoc title, the retried task's title, or the event summary. */
  title: string;
  taskKey?: string;
  repo?: string;
  /** Who enqueued it (`local:add`, the dashboard user, ...). */
  actor?: string;
  createdAt: number;
  /** Earliest pickup time while backing off after a deferral. */
  notBefore?: number;
  /** Consecutive deferrals of an ad-hoc task. */
  deferCount?: number;
  /** Last status message recorded on the row (e.g. the deferral reason). */
  message?: string;
  /** Ad-hoc prompt body, clipped to {@link QUEUED_BODY_LIMIT} characters. */
  body?: string;
  /** Whether {@link body} was clipped. */
  bodyTruncated?: boolean;
  /** Ad-hoc: number of accepted edits while the task was pending. */
  editCount?: number;
  /** Ad-hoc: a running task has a cancellation in flight. */
  cancelling?: boolean;
  /** Retry: the run being retried. */
  runId?: number;
  /** Webhook: provider event type (`issue_comment`, `gitlab:note`, ...). */
  eventType?: string;
  /** Webhook: the pull/merge request the event targets. */
  prNumber?: number;
  prUrl?: string;
  /** Webhook: processing attempts so far. */
  attempts?: number;
  lastError?: string;
  /** Automation: the scheduled job waiting for a slot (its dashboard id). */
  automationId?: string;
  /** PR job: the worker job kind (`conflict`, `auto_merge`, `review`, `ci_fix`). */
  jobKind?: JobKind;
  /**
   * PR job, held task (and an automation held by the daily cap): what it waits on — `exclusive` (another job on the same PR is
   * running), `repo` (the repository's per-repo limit), `global` (the worker's
   * concurrency limit), `memory` (host memory pressure), `disk` (temp or workspace disk nearly full), or `daily-cap` (a
   * per-day cap is reached). Tracker ticket: `open-pr-limit` (its repository is at `max_open_prs`).
   */
  waitingOn?: QueuedJobWaitReason | "open-pr-limit";
  /**
   * PR job or held task: when {@link waitingOn} is `memory` or `disk`, the host probe's detailed
   * reason; when `daily-cap`, which cap is reached and when it resets;
   * when `open-pr-limit`, how many pull requests are open.
   */
  blockReason?: string;
  /** Ad-hoc / tracker: task keys this task depends on (tracker: its native blockers). */
  dependsOn?: string[];
  /** Ad-hoc / tracker: how it waits on {@link dependsOn} (`merged` or `stacked`). */
  dependencyMode?: "merged" | "stacked";
  /** Ad-hoc / tracker: `waiting` or `blocked` on a dependency; unset once claimable. */
  dependencyState?: "waiting" | "blocked";
  /** Ad-hoc / tracker: why, naming the dependency (`local-foo PR #12 not merged`). */
  dependencyReason?: string;
  /** Ad-hoc / tracker: the dependency whose branch a stacked claim branched from. */
  stackedOn?: string;
  /**
   * Ad-hoc / tracker: each of {@link dependsOn} (then {@link stackedOn}, when
   * not among them) resolved to its status, newest run, and retry action.
   */
  dependencyLinks?: TaskLink[];
  /** Tracker: the tracker the ticket was polled from (`jira`). */
  tracker?: string;
  /** Tracker: the team that polled it (multi-team workspaces). */
  team?: string;
  /**
   * The task waits for the harness a usage limit interrupted it on
   * (`usage_limit_resume = "wait"`); `until` is when that limit resets.
   */
  usageLimitWait?: { harness: string; until: number };
}

/** A recently cancelled ad-hoc task (audit trail; it will not run). */
export interface CancelledTaskItem {
  /** Stable across polls: `ad-hoc:<row id>`. */
  id: string;
  taskKey: string;
  title: string;
  repo: string;
  createdAt: number;
  /** When it was cancelled (epoch ms). */
  cancelledAt?: number;
  /** `cli` (`worker cancel`) or `dashboard`. */
  cancelledBy?: "cli" | "dashboard";
  cancelReason?: string;
  /** Edits accepted while the task was pending. */
  editCount?: number;
}

export interface QueuedWorkResponse {
  items: QueuedWorkItem[];
  /** Every pending item, including those beyond the per-source limit. */
  total: number;
  /** Most recently cancelled ad-hoc tasks, newest first. */
  cancelled: CancelledTaskItem[];
  /**
   * Tasks whose agent CLI failed to start on their latest run: waiting to
   * retry with backoff, or given up. Present only when there are any. A
   * polled ticket has no queue row while it waits, so this is the only place
   * the queue shows it.
   */
  agentStartFailures?: AgentStartFailureView[];
}

/** Characters of an ad-hoc prompt served to the Overview. */
export const QUEUED_BODY_LIMIT = 4_000;

/** Recently cancelled ad-hoc tasks served next to the queue. */
export const CANCELLED_TASK_LIMIT = 10;

/** Map a cancelled ad-hoc row to its audit item. */
export function injectedTaskToCancelledItem(task: InjectedTask): CancelledTaskItem {
  return {
    id: `ad-hoc:${task.id}`,
    taskKey: task.taskKey,
    title: task.title,
    repo: task.repo,
    createdAt: task.createdAt,
    cancelledAt: task.finishedAt,
    cancelledBy: task.cancelledBy,
    cancelReason: task.cancelReason,
    ...(task.editCount > 0 ? { editCount: task.editCount } : {}),
  };
}

/** Rows read per source; the Overview shows a short list, not the whole backlog. */
export const QUEUED_SOURCE_LIMIT = 50;

/** Map a pending ad-hoc row to its queued item. */
export function injectedTaskToQueuedItem(task: InjectedTask): QueuedWorkItem {
  const truncated = task.body.length > QUEUED_BODY_LIMIT;
  return {
    id: `ad-hoc:${task.id}`,
    kind: "ad-hoc",
    title: task.title,
    taskKey: task.taskKey,
    repo: task.repo,
    actor: task.actor,
    createdAt: task.createdAt,
    notBefore: task.notBefore,
    deferCount: task.deferCount > 0 ? task.deferCount : undefined,
    message: task.message,
    editCount: task.editCount > 0 ? task.editCount : undefined,
    cancelling: task.cancelRequestedAt !== undefined ? true : undefined,
    body: task.body.trim() ? task.body.slice(0, QUEUED_BODY_LIMIT) : undefined,
    bodyTruncated: truncated || undefined,
    ...(task.dependsOn.length > 0
      ? {
          dependsOn: task.dependsOn,
          dependencyMode: task.dependencyMode ?? "merged",
          dependencyState: task.dependencyState,
          dependencyReason: task.dependencyReason,
        }
      : {}),
    ...(task.stackedOn ? { stackedOn: task.stackedOn } : {}),
  };
}

/** Map a tracker ticket held back by its blockers to its queued item. */
export function trackerWaitToQueuedItem(wait: TrackerDependencyWait): QueuedWorkItem {
  return {
    id: `tracker:${wait.team ?? ""}:${wait.taskKey}`,
    kind: "tracker",
    title: wait.taskKey,
    taskKey: wait.taskKey,
    repo: wait.repo,
    actor: wait.team ? `poll:${wait.tracker}:${wait.team}` : `poll:${wait.tracker}`,
    createdAt: wait.since,
    tracker: wait.tracker,
    team: wait.team,
    dependsOn: wait.dependsOn,
    dependencyMode: wait.dependencyMode,
    dependencyState: wait.state,
    dependencyReason: wait.reason,
    ...(wait.stackedOn ? { stackedOn: wait.stackedOn } : {}),
  };
}

/**
 * Mark the queued rows of tasks waiting for a usage limit to reset, and list
 * the waiting tasks that have no queue row of their own (polled tickets). An
 * ad-hoc wait without a pending row belongs to a cancelled or running task and
 * is left out.
 */
function withUsageLimitWaits(
  items: QueuedWorkItem[],
  waits: readonly OpenUsageLimitWait[],
): QueuedWorkItem[] {
  if (waits.length === 0) return items;
  const unlisted = new Set(waits);
  const marked = items.map((item) => {
    if (item.kind !== "ad-hoc" && item.kind !== "retry") return item;
    if (item.cancelling) return item;
    const wait = waits.find(
      (candidate) =>
        candidate.taskKey === item.taskKey && candidate.adHoc === (item.kind === "ad-hoc"),
    );
    if (!wait) return item;
    unlisted.delete(wait);
    return { ...item, usageLimitWait: { harness: wait.harness, until: wait.until } };
  });
  const tickets = [...unlisted]
    .filter((wait) => !wait.adHoc)
    .map((wait): QueuedWorkItem => ({
      id: `usage-limit:${wait.team ?? ""}:${wait.taskKey}`,
      kind: "usage-limit",
      title: wait.taskKey,
      taskKey: wait.taskKey,
      repo: wait.repo,
      createdAt: wait.since,
      ...(wait.team ? { team: wait.team } : {}),
      usageLimitWait: { harness: wait.harness, until: wait.until },
    }));
  return [...marked, ...tickets];
}

/** One-line dependency status of a queued item (`waiting: local-foo PR #12 not merged`). */
export function queuedDependencyStatus(item: QueuedWorkItem): string | undefined {
  if (!item.dependsOn?.length) return undefined;
  if (item.dependencyState && item.dependencyReason) {
    return `${item.dependencyState}: ${item.dependencyReason}`;
  }
  return `dependencies satisfied (${item.dependsOn.join(", ")})`;
}

/** A pending `scheduled_retries` row, as far as the Overview needs it. */
export interface PendingRetry {
  id: number;
  taskKey: string;
  runId?: number;
  team?: string;
  repo?: string;
  actor: string;
  message?: string;
  createdAt: number;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse one `scheduled_retries` row; null when a required column is unusable. */
function parsePendingRetryRow(row: unknown): PendingRetry | null {
  if (!isRecord(row)) return null;
  const id = optionalNumber(row.id);
  const taskKey = optionalText(row.task_key);
  const createdAt = optionalNumber(row.created_at);
  if (id === undefined || taskKey === undefined || createdAt === undefined) return null;
  return {
    id,
    taskKey,
    runId: optionalNumber(row.run_id),
    team: optionalText(row.team),
    repo: optionalText(row.repo),
    actor: optionalText(row.actor) ?? "unknown",
    message: optionalText(row.message),
    createdAt,
  };
}

/**
 * Pending dashboard retries, oldest first (the order the acquirer claims them).
 *
 * @param dbPath - Durable queue database
 * @param limit - Maximum rows to return
 */
export function readPendingRetries(dbPath: string, limit = QUEUED_SOURCE_LIMIT): PendingRetry[] {
  if (!existsSync(dbPath)) return [];
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    configureSqliteConnection(db, { readonly: true });
    const rows = db
      .query(
        `SELECT * FROM scheduled_retries WHERE status = 'pending'
         ORDER BY created_at ASC, id ASC LIMIT ?`,
      )
      .all(limit);
    return rows.map(parsePendingRetryRow).filter((row): row is PendingRetry => row !== null);
  } catch {
    // Missing table (older DB), locked/corrupt DB, or a file removed meanwhile.
    return [];
  } finally {
    db?.close();
  }
}

/**
 * Pending webhook deliveries from one database, oldest first.
 *
 * @param dbPath - Database holding `webhook_events`
 */
export function readPendingWebhookEvents(dbPath: string): WebhookEvent[] {
  if (!existsSync(dbPath)) return [];
  let queue: WebhookQueue | null = null;
  try {
    queue = new WebhookQueue({ dbPath, readonly: true });
    return queue.getPendingEvents().filter((event) => event.status === "pending");
  } catch {
    return [];
  } finally {
    queue?.close();
  }
}

/** What a webhook payload says about the work it will trigger. */
interface WebhookSummary {
  title: string;
  repo?: string;
  prNumber?: number;
  prUrl?: string;
}

function parsePayload(payload: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function field(record: unknown, key: string): unknown {
  return isRecord(record) ? record[key] : undefined;
}

/**
 * Summarize a persisted webhook payload. Payload shapes are provider-defined,
 * so every field is optional and an unknown shape still yields a title.
 *
 * @param eventType - Stored event type
 * @param payload - Stored JSON payload
 */
export function summarizeWebhookEvent(eventType: string, payload: string): WebhookSummary {
  const body = parsePayload(payload);
  if (eventType.startsWith("gitlab:")) {
    const target = field(body, "target");
    const number = optionalNumber(field(target, "changeNumber"));
    const kind = eventType.slice("gitlab:".length).replaceAll("_", " ");
    return {
      title: number !== undefined ? `GitLab ${kind} on !${number}` : `GitLab ${kind}`,
      repo: optionalText(field(target, "projectPath")),
      prNumber: number,
      prUrl: optionalText(field(target, "webUrl")),
    };
  }
  const repo = optionalText(field(field(body, "repository"), "full_name"));
  if (eventType === "pull_request_review") {
    const pr = field(body, "pull_request");
    const number = optionalNumber(field(pr, "number"));
    const prTitle = optionalText(field(pr, "title"));
    const reviewer = optionalText(field(field(field(body, "review"), "user"), "login"));
    const head = number !== undefined ? `Review on PR #${number}` : "PR review";
    return {
      title: [head, prTitle].filter(Boolean).join(": ") + (reviewer ? ` (by ${reviewer})` : ""),
      repo,
      prNumber: number,
      prUrl: optionalText(field(pr, "html_url")),
    };
  }
  if (eventType === "issue_comment") {
    const issue = field(body, "issue");
    const number = optionalNumber(field(issue, "number"));
    const issueTitle = optionalText(field(issue, "title"));
    const author = optionalText(field(field(field(body, "comment"), "user"), "login"));
    const head = number !== undefined ? `Comment on #${number}` : "PR comment";
    return {
      title: [head, issueTitle].filter(Boolean).join(": ") + (author ? ` (by ${author})` : ""),
      repo,
      prNumber: number,
      prUrl: optionalText(field(issue, "html_url")),
    };
  }
  return { title: eventType.replaceAll("_", " "), repo };
}

/** Map a pending webhook delivery to its queued item. */
export function webhookEventToQueuedItem(event: WebhookEvent): QueuedWorkItem {
  const summary = summarizeWebhookEvent(event.eventType, event.payload);
  return {
    id: `webhook:${event.id}`,
    kind: "webhook",
    title: summary.title,
    repo: summary.repo,
    createdAt: event.createdAt,
    eventType: event.eventType,
    prNumber: summary.prNumber,
    prUrl: summary.prUrl,
    attempts: event.attempts > 0 ? event.attempts : undefined,
    lastError: event.lastError,
  };
}

/** When an item becomes claimable: its creation, or the end of a backoff. */
export function queuedEligibleAt(item: QueuedWorkItem): number {
  return Math.max(item.createdAt, item.notBefore ?? 0);
}

/** Sources {@link collectQueuedWork} reads from; injected so tests can stub them. */
export interface QueuedWorkSources {
  /** Run-history database (may also hold webhook deliveries). */
  dbPath: string;
  /** Durable queue database. */
  queueDbPath: string;
  /** Workspace home, for reading the quota reserve setting when known. */
  workspaceDir?: string;
  /** Pending ad-hoc rows in pickup order; may throw when the DB is missing. */
  listInjected: (limit: number) => InjectedTask[];
  /** Running ad-hoc rows whose cancellation is in flight; may throw. */
  listCancelling?: (limit: number) => InjectedTask[];
  /** The run a retry re-runs, for its title and repo. */
  lookupRun: (id: number) => Pick<RunRecord, "taskDescription" | "repo"> | null;
  /** Pending count across every queue, beyond the listed rows. */
  pendingTotal: number;
  /** Scheduled jobs on this worker, for occurrences still waiting for a slot. */
  listAutomations?: () => DashboardAutomationView[];
  /** Recently cancelled ad-hoc rows, newest first; may throw when the DB is missing. */
  listCancelled?: (limit: number) => InjectedTask[];
  /** Claimed ad-hoc rows, for the tasks the supervisor still holds; may throw. */
  listRunning?: () => InjectedTask[];
  /** Jobs waiting in the worker's in-process supervisor (embedded dashboard only). */
  listSupervisorJobs?: () => QueuedJobSnapshot[];
  /** Resolve every listed item's dependency keys at once; unset serves keys unresolved. */
  resolveLinks?: (keys: readonly string[]) => Map<string, TaskLink>;
}

/** Dependency keys of an item in display order: its dependencies, then its stack base. */
function dependencyKeys(item: QueuedWorkItem): string[] {
  const keys = [...(item.dependsOn ?? [])];
  if (item.stackedOn && !keys.includes(item.stackedOn)) keys.push(item.stackedOn);
  return keys;
}

/**
 * The mode an item evaluates one dependency link in: a dependency in another
 * repo always waits for its merge; the rest follow the item's mode.
 */
function withDependencyMode(item: QueuedWorkItem, link: TaskLink): TaskLink {
  if (!item.dependencyMode) return link;
  // Only the ad-hoc gate evaluates dependencies across repos.
  const crossRepo = item.kind === "ad-hoc" && link.repo !== undefined && link.repo !== item.repo;
  return { ...link, mode: crossRepo ? "merged" : item.dependencyMode };
}

/**
 * Attach resolved dependency links to every item with dependencies, from one
 * batched lookup for the whole list. A key the lookup does not know is
 * served as `unknown`; a failed lookup leaves the items as they were.
 */
export function attachDependencyLinks(
  items: QueuedWorkItem[],
  resolveLinks: QueuedWorkSources["resolveLinks"],
): QueuedWorkItem[] {
  if (!resolveLinks) return items;
  const keys = [...new Set(items.flatMap(dependencyKeys))];
  if (keys.length === 0) return items;
  let links: Map<string, TaskLink>;
  try {
    links = resolveLinks(keys);
  } catch {
    return items;
  }
  return items.map((item) => {
    const own = dependencyKeys(item);
    if (own.length === 0) return item;
    return {
      ...item,
      dependencyLinks: own.map((key) =>
        withDependencyMode(item, links.get(key) ?? { key, status: "unknown" }),
      ),
    };
  });
}

const ACTIVITY_LABELS: Record<AutomationTrigger, string> = {
  scheduled: "schedule",
  manual: "Run now",
  trial: "Trial",
};

/**
 * Map an automation occurrence that holds its lease but has not been admitted
 * yet (no run row exists) to a queued item; `null` for anything else.
 */
export function waitingAutomationToQueuedItem(
  automation: DashboardAutomationView,
): QueuedWorkItem | null {
  const activity = automation.activity;
  if (activity?.state !== "waiting") return null;
  return {
    id: `automation:${automation.id}`,
    kind: "automation",
    title: automation.title ?? automation.id,
    repo: automation.repo,
    actor: activity.actor
      ? `${ACTIVITY_LABELS[activity.trigger]} (${activity.actor})`
      : ACTIVITY_LABELS[activity.trigger],
    createdAt: activity.since,
    message: activity.reason,
    automationId: automation.id,
  };
}

function retryToQueuedItem(
  retry: PendingRetry,
  lookupRun: QueuedWorkSources["lookupRun"],
): QueuedWorkItem {
  const run = retry.runId !== undefined ? lookupRun(retry.runId) : null;
  return {
    id: `retry:${retry.id}`,
    kind: "retry",
    title: deriveTaskTitle(run?.taskDescription) ?? retry.taskKey,
    taskKey: retry.taskKey,
    repo: retry.repo ?? run?.repo,
    actor: retry.actor,
    createdAt: retry.createdAt,
    message: retry.message,
    runId: retry.runId,
  };
}

/**
 * Pending work the worker has not started yet (`GET /api/queue`), in the
 * order it becomes claimable.
 *
 * @param sources - Databases and lookups to read from
 */
export function collectQueuedWork(sources: QueuedWorkSources): QueuedWorkResponse {
  let adHoc: QueuedWorkItem[] = [];
  try {
    adHoc = sources.listInjected(QUEUED_SOURCE_LIMIT).map(injectedTaskToQueuedItem);
  } catch {
    // Missing DB or table: no ad-hoc work queued.
  }
  let cancelling: QueuedWorkItem[] = [];
  try {
    cancelling = (sources.listCancelling?.(QUEUED_SOURCE_LIMIT) ?? []).map(
      injectedTaskToQueuedItem,
    );
  } catch {
    // Missing DB/table or a legacy row without the cancellation columns.
  }
  const retries = readPendingRetries(sources.queueDbPath).map((retry) =>
    retryToQueuedItem(retry, sources.lookupRun),
  );
  // Same disjoint-producer rule as the relay counts: read both DBs unless they coincide.
  const webhookDbs =
    resolve(sources.dbPath) === resolve(sources.queueDbPath)
      ? [sources.queueDbPath]
      : [sources.queueDbPath, sources.dbPath];
  const webhooks = webhookDbs
    .flatMap((path) => readPendingWebhookEvents(path))
    .slice(0, QUEUED_SOURCE_LIMIT)
    .map(webhookEventToQueuedItem);
  let supervisorJobs: QueuedJobSnapshot[] = [];
  try {
    supervisorJobs = sources.listSupervisorJobs?.() ?? [];
  } catch {
    // Best-effort like the automation catalog.
  }
  let automations: QueuedWorkItem[] = [];
  try {
    automations = (sources.listAutomations?.() ?? [])
      .map(waitingAutomationToQueuedItem)
      .filter((item): item is QueuedWorkItem => item !== null)
      .map((item) => withSupervisorDailyCap(item, supervisorJobs));
  } catch {
    // The scheduler catalog is best-effort here: the queue still lists the rest.
  }
  const prJobs = supervisorJobs
    .map(supervisorJobToQueuedItem)
    .filter((item): item is QueuedWorkItem => item !== null);
  const tracker = readTrackerDependencyWaits(sources.queueDbPath, QUEUED_SOURCE_LIMIT).map(
    trackerWaitToQueuedItem,
  );
  const waits = withUsageLimitWaits(
    [...adHoc, ...cancelling, ...retries, ...webhooks, ...automations, ...prJobs, ...tracker],
    listOpenUsageLimitWaits(
      sources.queueDbPath,
      Date.now(),
      sources.workspaceDir
        ? readConfiguredHarnessQuotaReservePercent(sources.workspaceDir)
        : undefined,
    ),
  );
  const waitingTickets = waits.filter((item) => item.kind === "usage-limit").length;
  const { items: listed, added: heldTickets } = withOpenPrHolds(
    waits,
    readOpenPrHolds(sources.queueDbPath).tickets.slice(0, QUEUED_SOURCE_LIMIT),
  );
  const heldTasks = withHeldTasks(listed, supervisorJobs, () =>
    (sources.listRunning?.() ?? []).map(injectedTaskToQueuedItem),
  );
  const items = attachDependencyLinks(
    heldTasks.items.sort((a, b) => queuedEligibleAt(a) - queuedEligibleAt(b)),
    sources.resolveLinks,
  );
  let cancelled: CancelledTaskItem[] = [];
  try {
    cancelled = (sources.listCancelled?.(CANCELLED_TASK_LIMIT) ?? []).map(
      injectedTaskToCancelledItem,
    );
  } catch {
    // Missing DB or table: nothing cancelled yet.
  }
  const agentStartFailures = readAgentStartFailures(sources.dbPath);
  // Waiting automations, supervisor jobs (PR jobs and held tasks), and held-back or
  // usage-limited tickets are not counted by the durable queues behind pendingTotal.
  return {
    items,
    total: Math.max(
      items.length,
      sources.pendingTotal +
        automations.length +
        prJobs.length +
        heldTasks.uncounted +
        tracker.length +
        waitingTickets +
        heldTickets,
    ),
    cancelled,
    ...(agentStartFailures.length > 0 ? { agentStartFailures } : {}),
  };
}

/**
 * `GET /api/queue` — pending ad-hoc tasks, retries, webhook deliveries,
 * waiting automations, held tasks and PR jobs, and tracker tickets held back by
 * their blockers.
 *
 * @param data - Dashboard data source
 */
export function handleQueuedWork(data: DashboardData): ApiResponse {
  const stats = data.getQueueStats();
  const body = collectQueuedWork({
    dbPath: data.dbPath,
    queueDbPath: data.queueDbPath,
    workspaceDir: data.workspaceDir,
    listInjected: (limit) => data.getInjectedTaskReadStore().listPending(limit),
    listCancelling: (limit) => data.getInjectedTaskReadStore().listCancelling(limit),
    listRunning: () => data.getInjectedTaskReadStore().listRunning(),
    lookupRun: (id) => data.getRunDetail(id)?.run ?? null,
    pendingTotal: stats.pending + stats.injected.pending + stats.retries.pending,
    listAutomations: () => data.getAutomations(),
    listCancelled: (limit) => data.getInjectedTaskReadStore().listRecentlyCancelled(limit),
    listSupervisorJobs: () => data.getSupervisorQueuedJobs(),
    resolveLinks: (keys) =>
      withTaskLinkDatabases(data.dbPath, data.queueDbPath, (dbs) => resolveTaskLinks(dbs, keys)),
  });
  return { status: 200, body };
}
