/** Parser for `GET /api/workspace`. */

import type {
  WorkspaceAutomationView,
  WorkspaceConfigView,
  WorkspaceEnvFileView,
  WorkspaceErrorMonitorView,
  WorkspaceEstimationView,
  WorkspaceRepoView,
  WorkspaceResponse,
  WorkspaceResponseMeta,
  WorkspaceRoutingRule,
  WorkspaceTeamView,
  WorkspaceTimeWindow,
} from "@/lib/api-workspace";
import {
  UNEXPECTED_RESPONSE,
  bool,
  count,
  errorOf,
  flag,
  isRecord,
  list,
  must,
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

type Workspace = WorkspaceConfigView["workspace"];
type Worker = WorkspaceConfigView["worker"];
type WorkerSchedule = NonNullable<Worker["schedule"]>;

const strings = list(str);
const envShape = { path: text, resolvedPath: text, exists: flag, keys: strings };
const envFile = object<WorkspaceEnvFileView>(envShape);
const scheduleShape = { cron: str, interval: str };

const timeWindow = object<WorkspaceTimeWindow>({
  spec: must(str),
  startMinutes: count,
  endMinutes: count,
});

const workerSchedule = object<WorkerSchedule>({
  active: list(timeWindow),
  blocked: list(timeWindow),
  timezone: str,
  catchUpMissed: flag,
});

const config = object<WorkspaceConfigView>({
  workspace: section<Workspace>({
    execution: section<Workspace["execution"]>({
      isolation: tag(),
      maxConcurrency: count,
      maxConcurrencyPerRepo: count,
    }),
    worktreesTtlDays: count,
    dashboard: flag,
    dashboardPort: num,
    ciFailureFix: flag,
    conflictResolution: or(tag(), () => "disabled"),
    conflictSchedule: object(scheduleShape),
  }),
  worker: section<Worker>({
    autoUpdate: flag,
    schedule: (value) => workerSchedule(value) ?? null,
  }),
  defaults: section<WorkspaceConfigView["defaults"]>({
    tracker: text,
    taskQuery: str,
    workerTaskArgs: str,
    prLabels: optionalList(str),
    pipelineFile: str,
    pollIntervalSeconds: count,
  }),
  sharedEnv: section<WorkspaceEnvFileView>(envShape),
  teams: list(
    object<WorkspaceTeamView>({
      name: must(str),
      tracker: text,
      taskQuery: str,
      repo: str,
      envFile,
      envKeys: strings,
    }),
  ),
  repos: list(
    object<WorkspaceRepoView>({
      name: must(str),
      remote: text,
      defaultBranch: str,
      prLabels: optionalList(str),
      pipelineFile: str,
      envFile,
      envKeys: strings,
    }),
  ),
  routing: list(
    object<WorkspaceRoutingRule>({
      repo: must(str),
      team: str,
      project: str,
      components: strings,
      labels: strings,
    }),
  ),
  automations: list(
    object<WorkspaceAutomationView>({
      ...scheduleShape,
      id: must(str),
      enabled: flag,
      repo: str,
      openPr: flag,
      allowNoChanges: flag,
      prompt: text,
      promptFile: str,
      promptError: str,
      harness: str,
      model: str,
      effort: str,
    }),
  ),
  estimations: list(
    object<WorkspaceEstimationView>({
      ...scheduleShape,
      id: must(str),
      enabled: flag,
      query: text,
    }),
  ),
  errorMonitors: list(
    object<WorkspaceErrorMonitorView>({
      id: must(str),
      provider: text,
      enabled: flag,
      repo: text,
      team: str,
      query: str,
      intervalSeconds: count,
      minOccurrences: count,
      maxIssuesPerTick: count,
      commentOnAction: flag,
      organization: text,
      project: text,
      baseUrl: str,
      envFile,
      envKeys: strings,
    }),
  ),
});

const metaShape = {
  workspaceDir: text,
  configPath: text,
  fileModifiedAt: num,
  workerStartedAt: num,
  staleSinceWorkerStart: bool,
  configSync: tag<NonNullable<WorkspaceResponseMeta["configSync"]>>(),
  appliedConfig: object<NonNullable<WorkspaceResponseMeta["appliedConfig"]>>({
    appliedAt: count,
    fileModifiedAt: count,
    rejectedReason: str,
    rejectedAt: num,
  }),
};

type Variant<S extends WorkspaceResponse["status"]> = Extract<WorkspaceResponse, { status: S }>;

const ok = object<Variant<"ok">>({
  ...metaShape,
  status: () => "ok",
  config: must(config),
});
const missing = object<Variant<"missing">>({
  ...metaShape,
  status: () => "missing",
  error: text,
});
const invalid = object<Variant<"invalid">>({
  ...metaShape,
  status: () => "invalid",
  error: text,
  problems: strings,
});

const workspaceResponse: Parser<WorkspaceResponse | undefined> = (value) => {
  switch (isRecord(value) ? value.status : undefined) {
    case "ok":
      return ok(value);
    case "missing":
      return missing(value);
    case "invalid":
      return invalid(value);
    default:
      // The discriminant is closed on purpose: the view has no way to render a
      // state this build does not know. The worker's own explanation is shown.
      throw new Error(unknownStatusMessage(value));
  }
};

function unknownStatusMessage(value: unknown): string {
  if (!isRecord(value)) return UNEXPECTED_RESPONSE;
  return errorOf(value)?.trim() || strings(value.problems).join("; ") || UNEXPECTED_RESPONSE;
}

export const parseWorkspaceResponse = response(workspaceResponse);
