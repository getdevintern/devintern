/** Parsers for the worker, sources, queue, automations and logs responses. */

import type {
  AutomationSchedule,
  AutomationsResponse,
  CancelledTaskItem,
  ClearHarnessLimitResult,
  DailyCapStatus,
  LogEntry,
  LogSourceInfo,
  LogsResponse,
  QueuedWorkItem,
  QueuedWorkResponse,
  ScheduledJobRunFilter,
  ScheduleSnapshot,
  SourceHealth,
  SourcesResponse,
  TaskLink,
  WorkerResponse,
  WorkerStatus,
} from "@/lib/api";
import type { AutomationActivity, AutomationDeferral } from "@/lib/api-automations";
import {
  bool,
  count,
  flag,
  list,
  must,
  nullable,
  num,
  object,
  optionalList,
  or,
  response,
  section,
  str,
  tag,
  text,
} from "@/lib/parse";
import { runRecord } from "./runs";

const strings = list(str);

export const workerStatus = section<WorkerStatus>({
  status: or(tag(), () => "unknown"),
  pid: num,
  startedAt: str,
  lockFile: str,
  reason: tag(),
  restartPending: object<NonNullable<WorkerStatus["restartPending"]>>({
    state: or(tag(), () => "waiting"),
    requestedAt: count,
    running: count,
    updatedAt: count,
  }),
});

const scheduleSnapshot = object<ScheduleSnapshot>({
  enabled: flag,
  pickupAllowed: or(bool, () => true),
  active: strings,
  blocked: strings,
  timezone: text,
  catchUpMissed: flag,
  manualRequested: flag,
  nextChange: object<NonNullable<ScheduleSnapshot["nextChange"]>>({
    at: must(num),
    kind: must(tag()),
  }),
});

const sourceHealth = object<SourceHealth>({
  provider: text,
  sourceId: must(str),
  status: or(tag(), () => "unreadable"),
  checkedAt: count,
  lastSuccessAt: num,
  consecutiveFailures: count,
  message: str,
  retryAfterAt: num,
});

type Queue = WorkerResponse["queue"];
type PendingRunning = Queue["retries"];
const pendingRunning = section<PendingRunning>({ pending: count, running: count });

export const parseWorkerResponse = response(
  object<WorkerResponse>({
    worker: workerStatus,
    queue: section<Queue>({
      pending: count,
      processing: count,
      failed: count,
      injected: pendingRunning,
      retries: pendingRunning,
    }),
    agentPrs: section<WorkerResponse["agentPrs"]>({ open: count, closed: count }),
    schedule: (value) => (value === null ? null : scheduleSnapshot(value)),
    cursors: list(
      object<WorkerResponse["cursors"][number]>({
        source: must(str),
        cursorValue: text,
        updatedAt: count,
      }),
    ),
    dbPath: text,
    dbMissing: flag,
    queueDbPath: text,
    queueDbMissing: flag,
    sources: optionalList(sourceHealth),
    sourcesError: str,
    dailyCap: object<DailyCapStatus>({
      runs: count,
      agentMinutes: count,
      dayStart: count,
      resetsAt: count,
      maxRunsPerDay: num,
      maxAgentMinutesPerDay: num,
      reached: str,
    }),
  }),
);

export const parseSourcesResponse = response(
  object<SourcesResponse>({ sources: list(sourceHealth) }),
);

const automationSchedule = object<AutomationSchedule>({
  id: must(str),
  kind: tag(),
  title: str,
  enabled: flag,
  schedule: str,
  repo: str,
  prompt: text,
  promptFile: str,
  promptError: str,
  openPr: bool,
  harness: str,
  model: str,
  effort: str,
  nextDueAt: num,
  query: str,
  team: str,
  runFilter: object<ScheduledJobRunFilter>({ automationId: str, origin: tag() }),
  lastRun: runRecord,
  activity: object<AutomationActivity>({
    state: must(tag()),
    since: count,
    trigger: or(tag(), () => "scheduled"),
    reason: str,
  }),
  deferral: object<AutomationDeferral>({ until: must(num), harness: str }),
});

export const parseAutomationsResponse = response(
  object<AutomationsResponse>({ automations: list(automationSchedule) }),
);

const taskLink = object<TaskLink>({
  key: must(str),
  status: or(tag(), () => "unknown"),
  repo: str,
  mode: tag(),
  latestRunId: num,
  latestRunStatus: tag(),
  queuedItemId: str,
  retryKind: tag(),
});

const queuedWorkItem = object<QueuedWorkItem>({
  id: must(str),
  kind: must(tag()),
  title: text,
  taskKey: str,
  repo: str,
  actor: str,
  createdAt: count,
  notBefore: num,
  deferCount: num,
  message: str,
  editCount: num,
  cancelling: bool,
  body: str,
  bodyTruncated: bool,
  runId: num,
  eventType: str,
  prNumber: num,
  prUrl: str,
  attempts: num,
  lastError: str,
  automationId: str,
  jobKind: str,
  waitingOn: tag(),
  blockReason: str,
  dependsOn: optionalList(str),
  dependencyMode: tag(),
  dependencyState: tag(),
  dependencyReason: str,
  stackedOn: str,
  dependencyLinks: optionalList(taskLink),
  tracker: str,
  team: str,
});

export const parseQueuedWorkResponse = response(
  object<QueuedWorkResponse>({
    items: list(queuedWorkItem),
    total: count,
    cancelled: optionalList(
      object<CancelledTaskItem>({
        id: must(str),
        taskKey: text,
        title: text,
        repo: text,
        createdAt: count,
        cancelledAt: num,
        cancelledBy: tag(),
        cancelReason: str,
        editCount: num,
      }),
    ),
  }),
);

export const parseLogsResponse = response(
  object<LogsResponse>({
    available: flag,
    entries: list(
      object<LogEntry>({
        index: must(num),
        timestamp: nullable(num),
        level: or(tag(), () => "info"),
        stream: or(tag(), () => "out"),
        message: text,
        taskKey: str,
        runId: num,
        runStatus: tag(),
      }),
    ),
    sources: list(
      object<LogSourceInfo>({
        path: must(str),
        stream: or(tag(), () => "out"),
        exists: flag,
        totalBytes: count,
        readBytes: count,
        truncated: flag,
        error: text,
      }),
    ),
    truncated: flag,
  }),
);

// The outcome fields are required: defaults would report a clear the server never confirmed.
export const parseClearHarnessLimitResult = response(
  object<ClearHarnessLimitResult>({
    harness: must(str),
    cleared: must(bool),
    untilMs: num,
    workerRunning: flag,
    activeHarness: str,
    message: text,
  }),
);
