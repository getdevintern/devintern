/**
 * Dashboard API
 *
 * JSON handlers over the worker's local state (SQLite run records, agent PRs,
 * cursors, queue counts, plus the tailed worker capture files), read through
 * `DashboardData` (`dashboard-data.ts`). The run retry action lives in
 * `dashboard-run-retry.ts`; both are re-exported here. `dashboard-server.ts`
 * maps the handlers to routes.
 *
 * The database may not exist yet (fresh install, worker never run) or may
 * predate some tables (older versions). Every handler degrades to an empty
 * state instead of failing, so the dashboard always renders.
 */

import type { ManualTriggerOutcome } from "../automation/acquirer";
import { listOpenUsageLimitWaits } from "../state/usage-limit-waits";
import { RUN_OUTCOME_CLASSES, isRunOutcomeClass } from "../state/run-outcome";
import { hostTimeZone, isValidTimeZone } from "../state/run-activity";
import type { RunOrigin, RunStatus } from "../state/run-recorder";
import { readRunLineage } from "../state/run-lineage";
import { readNewerAttempt } from "../state/run-newer-attempt";
import { readRunSuggestions } from "../state/run-suggestions";
import { readTaskDependents } from "./task-links";
import type { RetryActor } from "../state/run-retry";
import type { WorkerLogLevel } from "./worker-logs";
import { relayWorkerView } from "../relay/worker-identity";
import { parseAgentPrsQuery } from "./dashboard-agent-prs";
import { MAX_RUNS_LIMIT, RUN_ORIGINS, RUN_STATUSES } from "./dashboard-run-filters";
import { withAgentStartFailures } from "./agent-start-health";
import { buildUsageStatus } from "./usage-status";
import { readConfiguredHarnessQuotaReservePercent } from "../worker/harness-quota-config";
import { withDailyCap } from "../worker/daily-cap";
import { resolveWorkerStatus } from "./dashboard-worker-status";
import { DashboardData } from "./dashboard-data";
import type { RunRetryInfo } from "./dashboard-data";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

export { resolveWorkerStatus };
export type { WorkerStatusView } from "./dashboard-worker-status";
export { DashboardData };
export type {
  EnrichedLogEntry,
  RunHarnessLogFile,
  RunRetryInfo,
  WorkerQueueStats,
} from "./dashboard-data";
export type { ApiResponse };
export { handleRetryRun } from "./dashboard-run-retry";
export type { RetryHandlerDeps } from "./dashboard-run-retry";

const STATS_WINDOWS: Record<string, number | null> = {
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
  all: null,
};

const DEFAULT_LIMIT = 50;

const LOG_LEVELS: (WorkerLogLevel | "all")[] = ["all", "info", "warn", "error"];
const DEFAULT_LOG_LIMIT = 500;
const MAX_LOG_LIMIT = 1000;

export type { AgentPrView, OpenAgentPrView } from "./dashboard-agent-prs";
export type { DashboardAutomationView } from "./dashboard-automation-view";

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
  actor?: string,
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

  const trigger =
    deps.trigger ??
    ((id: string) => data.getAutomationActions().trigger(id, actor ? { actor } : undefined));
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

/** `{ [name]: value }` when the query parameter is present and non-empty, else `{}`. */
function optionalParam<K extends string>(
  params: URLSearchParams,
  name: K,
): Partial<Record<K, string>> {
  const value = params.get(name);
  return value ? ({ [name]: value } as Record<K, string>) : {};
}

/**
 * `GET /api/runs` — paginated run list with optional filters.
 *
 * @param data - Dashboard data source
 * @param params - Query params: `limit`, `offset`, `status`, `origin`, `taskKey`,
 *   `automationId`, `outcomeClass`, `proposalId`
 */
export function handleRuns(data: DashboardData, params: URLSearchParams): ApiResponse {
  const rawLimit = params.get("limit");
  const rawOffset = params.get("offset");
  const limit = rawLimit === null ? DEFAULT_LIMIT : parseInt(rawLimit, 10);
  const offset = rawOffset === null ? 0 : parseInt(rawOffset, 10);
  if (!Number.isFinite(limit) || limit < 1 || limit > MAX_RUNS_LIMIT) {
    return badRequest(`limit must be between 1 and ${MAX_RUNS_LIMIT}`);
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
    ...optionalParam(params, "proposalId"),
    limit,
    offset,
  });
  return { status: 200, body: result };
}

/** Retry result runs followed from a run, so a re-run of a re-run still counts. */
const MAX_RETRY_RESULT_RUNS = 20;

function retryRunIds(data: DashboardData, retry: RunRetryInfo): number[] {
  const ids = new Set<number>();
  const collect = (info: RunRetryInfo | null) => {
    for (const entry of info?.audit ?? []) {
      if (entry.resultRun && ids.size < MAX_RETRY_RESULT_RUNS) ids.add(entry.resultRun.id);
    }
  };
  collect(retry);
  // A Set visits values added during iteration, so this walks the whole chain.
  for (const id of ids) collect(data.getRetryInfo(id));
  return [...ids];
}

/**
 * `GET /api/runs/:id` — a run with its stages in insertion order and its
 * retry action metadata (eligibility + audit trail). `newerAttempt` is present
 * when a later run attempted the same work.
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
  const retry = data.retryInfoFor(detail.run);
  const newerAttempt = readNewerAttempt(data.dbPath, detail.run, retryRunIds(data, retry));
  return {
    status: 200,
    body: {
      run: detail.run,
      stages: detail.stages,
      retry,
      agentUsage: data.getRunAgentUsage(id),
      harnessLogs: data.listRunHarnessLogs(id),
      artifacts: data.listRunArtifacts(id),
      lineage: readRunLineage(data.dbPath, data.queueDbPath, detail.run),
      suggestions: readRunSuggestions(data.dbPath, id),
      blocks: readTaskDependents(data.dbPath, data.queueDbPath, detail.run.taskKey),
      ...(newerAttempt ? { newerAttempt } : {}),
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
  if (!data.getRunDetail(id)) return { status: 404, body: { error: `run ${id} not found` } };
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
  if (!data.getRunDetail(id)) return { status: 404, body: { error: `run ${id} not found` } };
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

function withUsageLimitWaits(queueDbPath: string, workspaceDir: string) {
  const usageLimitWaits = listOpenUsageLimitWaits(
    queueDbPath,
    Date.now(),
    readConfiguredHarnessQuotaReservePercent(workspaceDir),
  );
  return usageLimitWaits.length > 0 ? { usageLimitWaits } : {};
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
      // Additive, only when present: tasks waiting for a usage limit to reset.
      ...withUsageLimitWaits(data.queueDbPath, data.workspaceDir),
      // Additive: per-harness usage-limit state (including an unconfirmed short window).
      usage: buildUsageStatus(data.workspaceDir, data.queueDbPath),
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
