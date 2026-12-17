/** Parsers for the run, run-detail and task-activity responses. */

import type {
  HarnessLogContent,
  HarnessLogFile,
  NewerAttempt,
  RetryAuditEntry,
  RetryInfo,
  RetryResultRun,
  RunDetailResponse,
  RunLineage,
  RunLineageParent,
  RunOrigin,
  RunRecord,
  RunStageRecord,
  RunStatus,
  RunsResponse,
  SpawnedDelegatedTask,
  SpawnedFollowUpRun,
  SpawnedTrackerIssue,
  SpawnedWork,
  TaskActivityResponse,
  TaskArtifactContent,
  TaskArtifactFile,
  TaskDependent,
} from "@/lib/api";
import type { RunSuggestion } from "@/lib/api-suggestions";
import {
  bool,
  count,
  flag,
  isRecord,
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
import type { Parser } from "@/lib/parse";

export const runStatus = or<RunStatus>(tag(), () => "abandoned");
export const runOrigin = or<RunOrigin>(tag(), () => "manual");

export const runRecord = object<RunRecord>({
  id: must(num),
  origin: runOrigin,
  automationId: str,
  dashboardChatId: str,
  dashboardProposalId: str,
  dashboardActor: str,
  ticketKey: str,
  ticketUrl: str,
  taskDescription: str,
  taskTitle: str,
  taskKey: str,
  tracker: str,
  harness: str,
  branch: str,
  repo: str,
  prNumber: num,
  prUrl: str,
  status: runStatus,
  outcomeReason: str,
  attempt: num,
  step: str,
  stepStartedAt: num,
  stepActive: bool,
  startedAt: count,
  finishedAt: num,
  outcomeClass: tag(),
  failureStage: str,
  failureCause: str,
  workStatus: tag(),
  workRef: str,
});

export const runList = list(runRecord);

export const parseRunsResponse = response(object<RunsResponse>({ runs: runList, total: count }));

export const parseTaskActivityResponse = response(
  object<TaskActivityResponse>({ runs: runList, recentLimit: count }),
);

const stageRecord = object<RunStageRecord>({
  id: must(num),
  runId: count,
  stage: must(tag()),
  status: or(tag(), () => "skipped"),
  summary: str,
  detail: str,
  createdAt: count,
  startedAt: num,
});

const retryResultRun = object<RetryResultRun>({
  id: must(num),
  status: runStatus,
  outcomeReason: str,
  startedAt: count,
});

const retryAuditEntry = object<RetryAuditEntry>({
  id: must(num),
  runId: count,
  taskKey: str,
  actor: text,
  action: or(tag(), () => "failed"),
  command: str,
  pid: num,
  message: str,
  createdAt: count,
  resultRun: retryResultRun,
});

const retryInfo = section<RetryInfo>({
  eligible: flag,
  kind: tag(),
  reason: str,
  audit: list(retryAuditEntry),
});

const harnessLogFile = object<HarnessLogFile>({
  name: must(str),
  size: count,
  modifiedAt: count,
  startedAt: nullable(num),
  origin: text,
  taskKey: str,
  runId: num,
  attempt: num,
  label: str,
});

export const parseHarnessLogContent = response(
  object<HarnessLogContent>({ name: text, content: text, truncated: flag, totalBytes: count }),
);

const taskArtifactFile = object<TaskArtifactFile>({
  id: must(str),
  key: text,
  name: text,
  title: text,
  kind: text,
  mediaType: text,
  step: text,
  iteration: count,
  commitSha: str,
  createdAt: count,
  size: count,
  available: flag,
  publication: object<NonNullable<TaskArtifactFile["publication"]>>({
    status: must(tag()),
    commentUrl: str,
    message: str,
  }),
  upload: object<NonNullable<TaskArtifactFile["upload"]>>({
    status: must(tag()),
    message: str,
    notice: str,
  }),
});

export const parseTaskArtifactContent = response(
  object<TaskArtifactContent>({
    name: text,
    content: nullable(str),
    truncated: flag,
    totalBytes: count,
  }),
);

const lineageParent = object<RunLineageParent>({
  runId: must(num),
  origin: runOrigin,
  status: runStatus,
  relation: or(tag(), () => "follow_up"),
  automationId: str,
  taskKey: str,
  prNumber: num,
  prUrl: str,
});

const delegatedTask = object<SpawnedDelegatedTask>({
  kind: () => "delegated_task",
  id: count,
  taskKey: must(str),
  title: str,
  status: tag(),
  latestRunId: num,
  latestRunStatus: tag(),
  prNumber: num,
  prUrl: str,
});

const trackerIssue = object<SpawnedTrackerIssue>({
  kind: () => "tracker_issue",
  key: must(str),
  tracker: str,
  url: str,
  title: str,
});

const followUpRun = object<SpawnedFollowUpRun>({
  kind: () => "follow_up_run",
  runId: must(num),
  origin: runOrigin,
  status: runStatus,
  startedAt: count,
});

/** Spawned work of a kind this build does not know is left out. */
const spawnedWork: Parser<SpawnedWork | undefined> = (value) => {
  switch (isRecord(value) ? value.kind : undefined) {
    case "delegated_task":
      return delegatedTask(value);
    case "tracker_issue":
      return trackerIssue(value);
    case "follow_up_run":
      return followUpRun(value);
    default:
      return undefined;
  }
};

export const runLineage = object<RunLineage>({
  parent: nullable(lineageParent),
  spawned: list(spawnedWork),
});

const taskDependent = object<TaskDependent>({
  key: must(str),
  title: text,
  queuedItemId: text,
  latestRunId: num,
  dependencyState: tag(),
  dependencyReason: str,
});

const runSuggestion = object<RunSuggestion>({
  runId: count,
  id: must(str),
  kind: or(tag(), () => "note"),
  title: text,
  body: text,
  repo: str,
  status: or(tag(), () => "open"),
  taskKey: str,
  actedBy: str,
  actedAt: num,
});

const newerAttempt = object<NewerAttempt>({
  id: must(num),
  status: runStatus,
  startedAt: count,
  prUrl: str,
  prNumber: num,
  count: or(num, () => 1),
});

export const parseRunDetailResponse = response(
  object<RunDetailResponse>({
    run: must(runRecord),
    stages: list(stageRecord),
    retry: retryInfo,
    harnessLogs: list(harnessLogFile),
    artifacts: list(taskArtifactFile),
    lineage: runLineage,
    blocks: optionalList(taskDependent),
    suggestions: optionalList(runSuggestion),
    newerAttempt,
  }),
);
