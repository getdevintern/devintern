/**
 * `GET /api/overview` — capacity, harness failover, and tracker freshness for
 * the dashboard landing page.
 *
 * A separate endpoint instead of extending `GET /api/worker`: the status strip
 * polls `/api/worker` on every page, while this view also parses
 * `workspace.toml` and the workspace `.env`, so that cost stays on the
 * overview page and the `/api/worker` contract stays unchanged.
 *
 * Everything is derived from durable state (runs DB, `webhook_meta`, cursors,
 * `workspace.toml`), so a standalone dashboard reports the same picture as
 * one embedded in the worker.
 */

import { getHarness, parseHarnessList } from "@devintern/agent-harness";

import type { RunOrigin, RunRecord } from "../state/run-recorder";
import { getWorkerFailover } from "../worker/failover";
import {
  DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
  evaluateQuota,
  normalizeQuotaReservePercent,
  toHarnessQuotaStatus,
} from "../worker/harness-quota";
import type { HarnessQuotaStatus } from "../worker/harness-quota";
import { AUTO_MERGE_WAITING_STEP } from "../worker/daily-cap";
import { repoBudgetUse, RUN_ORIGIN_CHECKOUT_CLASS } from "../worker/supervisor";
import { isUnconfirmedWindow } from "../worker/usage-limit-state";
import type { WorkspaceConfig } from "../workspace/config";
import { workspaceConfigPath } from "../workspace/paths";
import type { ApiResponse, DashboardData, WorkerStatusView } from "./dashboard-api";
import { resolveWorkerStatus } from "./dashboard-api";
import { readDashboardFailoverState } from "./dashboard-db";
import type { DashboardFailoverState } from "./dashboard-db";
import { loadDashboardWorkspaceConfig } from "./dashboard-workspace";
import { resolveHarnessChainSource } from "./harness-pause";
import type { HarnessChainSource } from "./harness-pause";

/** One unfinished run, trimmed for the capacity panel. */
export interface OverviewRunningRun {
  id: number;
  origin: RunOrigin;
  taskKey?: string;
  /** Repo as recorded on the run (a workspace repo name or `owner/repo`). */
  repo?: string;
  /** Workspace repo the run was attributed to, when it matched one. */
  workspaceRepo?: string;
  team?: string;
  harness?: string;
  step?: string;
  startedAt: number;
}

export interface OverviewRepoCapacity {
  /** Workspace repo name, or the run's raw repo when it matched none. */
  repo: string;
  /** Every unfinished run of the repo: the sum of the four counts below. */
  running: number;
  /** `[workspace.execution].max_concurrency_per_repo`; null without a config. */
  maxConcurrency: number | null;
  /** Whether the repo is declared in `workspace.toml`. */
  configured: boolean;
  /** Task and PR jobs counted against `maxConcurrency`. */
  budgetRuns: number;
  /** 1 when the repo's only PR job runs on top of a full budget, which is allowed. */
  exemptPrJobs: number;
  /** Automations, which the per-repo limit does not cover. */
  outOfBudget: number;
  /** PR jobs with a run record that still wait for a slot. */
  waiting: number;
  /** `budgetRuns` exceeds the limit: more than the scheduler admits. */
  overCapacity: boolean;
}

export interface OverviewCapacity {
  /** Unfinished (`in_progress`) runs in the runs database. */
  running: number;
  /** `[workspace.execution].max_concurrency`; null without a valid config. */
  maxConcurrency: number | null;
  /** Runs holding a global slot: `running` without the ones in `waiting`. */
  slotRuns: number;
  /** PR jobs with a run record that still wait for a slot. */
  waiting: number;
  /** `slotRuns` exceeds `maxConcurrency`: more than the scheduler admits. */
  overCapacity: boolean;
  /** Configured repos first (in config order), then unmatched run repos. */
  perRepo: OverviewRepoCapacity[];
  /** Running runs that carry no repo at all. */
  unattributed: number;
  runs: OverviewRunningRun[];
}

/**
 * Health of one chain entry from persisted usage-limit windows.
 * `unknown` means the persisted failover state could not be read.
 */
/**
 * `unconfirmed`: the harness's last usage-limit window has elapsed, but no run
 * on it has succeeded since, so the quota may still be exhausted (the worker
 * only learns otherwise when its next agent run hits the limit again). A
 * `limited` entry with `unconfirmed: true` is the open short window of a
 * first text-only detection, rechecked at `recheckAt`.
 */
export type OverviewHarnessState = "healthy" | "limited" | "unconfirmed" | "unknown";

/** How far back an elapsed limit still makes a harness `unconfirmed`. */
export const UNCONFIRMED_LIMIT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

export interface OverviewHarnessEntry {
  name: string;
  /** 0 = primary. */
  priority: number;
  /** Whether the name resolves to a registered harness. */
  known: boolean;
  active: boolean;
  state: OverviewHarnessState;
  /** Usage-limit window end (epoch ms), only while `limited`. */
  limitedUntil?: number;
  /**
   * True while the open window is a short, unconfirmed text-only detection
   * (a limit event is trusted at once).
   */
  unconfirmed?: boolean;
  /** When the short window will be rechecked (epoch ms), while `unconfirmed`. */
  recheckAt?: number;
  /** When the last usage limit was hit (epoch ms), only while `unconfirmed`. */
  lastLimitedAt?: number;
  /** When that last limit window ended (epoch ms), only while `unconfirmed`. */
  limitEndedAt?: number;
  /** Latest reported quota windows, when the harness reports quota and it is fresh. */
  quota?: HarnessQuotaStatus;
}

export interface OverviewHarnesses {
  /** Where `AGENT_HARNESS` came from (workspace `.env` wins, like the worker). */
  source: HarnessChainSource;
  entries: OverviewHarnessEntry[];
  /**
   * Entry the worker selects: the highest-priority one without an open
   * window (the primary while everything is limited). Null when unknown.
   */
  active: string | null;
  /** Active harness last persisted by the worker, for comparison. */
  persistedActive?: string;
  /**
   * No entry can start a run: each is inside a usage-limit window or (live
   * worker only) cooling down after failing to start. New agent work is paused.
   */
  allExhausted: boolean;
  /**
   * While exhausted, when the first entry becomes usable again (epoch ms): the
   * later of an entry's usage window and start cooldown, earliest across entries.
   */
  resumesAt?: number;
  /**
   * Present while exhausted when a start cooldown blocks at least one entry
   * that has no usage-limit window, so "every harness hit its usage limit"
   * would be wrong.
   */
  startFailurePause?: boolean;
  /** False when `webhook_meta` could not be read (entries are `unknown`). */
  stateAvailable: boolean;
}

export interface OverviewTrackerSource {
  /** Team name; absent for the single `[defaults]` poller. */
  team?: string;
  tracker: string;
  taskQuery?: string;
  repo?: string;
  /** Cursor key the poller writes (`<tracker>:<team>` or `<tracker>`). */
  cursorSource: string;
  /** When the poller last advanced its cursor (epoch ms). */
  lastPolledAt?: number;
  cursorValue?: string;
}

export interface OverviewTrackers {
  /** `teams` for `[[teams]]`, `defaults` for the single poller, `none` otherwise. */
  mode: "teams" | "defaults" | "none";
  pollIntervalSeconds?: number;
  sources: OverviewTrackerSource[];
}

/** `GET /api/overview` body. */
export interface OverviewResponse {
  generatedAt: number;
  worker: WorkerStatusView;
  config: {
    status: "ok" | "missing" | "invalid";
    path: string;
    error?: string;
  };
  capacity: OverviewCapacity;
  harnesses: OverviewHarnesses;
  trackers: OverviewTrackers;
}

/** Normalize a git remote to `owner/repo` (best effort; null when unparseable). */
export function remoteSlug(remote: string): string | null {
  const trimmed = remote
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const scp = trimmed.match(/^[^@/\s]+@[^:/\s]+:(.+)$/);
  const path = scp ? scp[1] : trimmed.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i)?.[1];
  if (!path) return null;
  const parts = path.split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/").toLowerCase() : null;
}

/** Map a run's recorded repo onto a configured workspace repo name. */
function matchWorkspaceRepo(
  runRepo: string | undefined,
  config: WorkspaceConfig | null,
): string | undefined {
  if (!runRepo || !config) return undefined;
  const lowered = runRepo.toLowerCase();
  const byName = config.repos.find((repo) => repo.name.toLowerCase() === lowered);
  if (byName) return byName.name;
  return config.repos.find((repo) => remoteSlug(repo.remote) === lowered)?.name;
}

/**
 * Whether a run's job still waits in the supervisor queue. The worker opens
 * the records of auto-merge checks and conflict resolutions before it
 * schedules them: a check carries an explicit waiting step, and a conflict run
 * belongs to the worker process itself until its admitted job starts the
 * resolver. Every other record is created by the admitted job.
 */
function isWaitingForSlot(run: RunRecord, worker?: WorkerStatusView): boolean {
  if (run.origin === "auto_merge") {
    return run.step === AUTO_MERGE_WAITING_STEP && run.stepActive !== false;
  }
  if (run.origin !== "conflict_resolution") return false;
  if (!worker || worker.status === "stopped" || worker.pid === undefined) return false;
  // A record older than the worker is an orphan whose pid was reused.
  const workerStartedAt = worker.startedAt ? Date.parse(worker.startedAt) : 0;
  return run.ownerPid === worker.pid && !(run.startedAt < workerStartedAt);
}

/** Unfinished runs of one repo, split by how the supervisor budgets them. */
interface RepoRunCounts {
  repo: string;
  configured: boolean;
  tasks: number;
  prs: number;
  outOfBudget: number;
  waiting: number;
}

function toRepoCapacity(counts: RepoRunCounts, limit: number | null): OverviewRepoCapacity {
  const { repo, configured, tasks, prs, outOfBudget, waiting } = counts;
  const use = repoBudgetUse({ tasks, prs }, limit ?? Infinity);
  return {
    repo,
    running: tasks + prs + outOfBudget + waiting,
    maxConcurrency: limit,
    configured,
    budgetRuns: use.used,
    exemptPrJobs: use.exemptPrJobs,
    outOfBudget,
    waiting,
    overCapacity: use.over,
  };
}

/**
 * Capacity from unfinished runs vs the configured concurrency limits.
 *
 * `running` counts every `in_progress` run. `overCapacity` applies the
 * supervisor's own rules (`worker/supervisor.ts`): per repo, task and PR jobs
 * share the limit, one PR job may run on top of it, and automations are
 * outside it; globally, every admitted job takes a slot. Jobs still queued in
 * the supervisor count against neither.
 *
 * What is left over a limit was not admitted under it: rows a crashed worker
 * left behind before orphan recovery (pair it with `worker.status`), commands
 * run by hand next to the worker, or jobs admitted before the limit was lowered.
 *
 * @param worker - Worker liveness, to recognize conflict runs still queued
 */
export function buildCapacity(
  runs: RunRecord[],
  config: WorkspaceConfig | null,
  worker?: WorkerStatusView,
): OverviewCapacity {
  const maxConcurrency = config?.workspace.execution.maxConcurrency ?? null;
  const perRepoMax = config?.workspace.execution.maxConcurrencyPerRepo ?? null;
  const perRepo = new Map<string, RepoRunCounts>();
  const countsOf = (repo: string, configured: boolean): RepoRunCounts => {
    const known = perRepo.get(repo);
    if (known) return known;
    const counts = { repo, configured, tasks: 0, prs: 0, outOfBudget: 0, waiting: 0 };
    perRepo.set(repo, counts);
    return counts;
  };
  for (const repo of config?.repos ?? []) countsOf(repo.name, true);
  let unattributed = 0;
  let waiting = 0;
  const trimmed = runs.map((run): OverviewRunningRun => {
    const workspaceRepo = matchWorkspaceRepo(run.repo, config);
    const key = workspaceRepo ?? run.repo;
    const queued = isWaitingForSlot(run, worker);
    if (queued) waiting += 1;
    if (key) {
      const counts = countsOf(key, false);
      const checkoutClass = RUN_ORIGIN_CHECKOUT_CLASS[run.origin];
      if (queued) counts.waiting += 1;
      else if (checkoutClass === "task_worktree") counts.tasks += 1;
      else if (checkoutClass === "pr_worktree") counts.prs += 1;
      else counts.outOfBudget += 1;
    } else {
      unattributed += 1;
    }
    return {
      id: run.id,
      origin: run.origin,
      taskKey: run.taskKey,
      repo: run.repo,
      workspaceRepo,
      team: run.team,
      harness: run.harness,
      step: run.step,
      startedAt: run.startedAt,
    };
  });
  const slotRuns = runs.length - waiting;
  return {
    running: runs.length,
    maxConcurrency,
    slotRuns,
    waiting,
    overCapacity: maxConcurrency !== null && slotRuns > maxConcurrency,
    perRepo: [...perRepo.values()].map((counts) => toRepoCapacity(counts, perRepoMax)),
    unattributed,
    runs: trimmed,
  };
}

/**
 * Failover state the harness section reads: the persisted windows plus, for a
 * dashboard embedded in the worker, the live startup-failure cooldowns
 * (harness name → end, epoch ms), which are never persisted.
 */
interface OverviewFailoverState extends DashboardFailoverState {
  startCooldowns?: Record<string, number>;
  /** Configured quota reserve for this view (defaults to the workspace default). */
  quotaReservePercent?: number;
}

/**
 * Harness chain health from persisted usage-limit windows.
 *
 * Mirrors {@link import("../agent/harness-failover").HarnessFailover}'s
 * selection: expired windows are healthy, and the active entry is the
 * highest-priority one without an open window. Install checks are skipped
 * (they spawn processes and this endpoint is polled).
 *
 * Gap: startup-failure cooldowns (`HarnessFailover.unavailable`, a 60 s
 * process-only skip for a harness that cannot start under the sandbox) are
 * deliberately not persisted, so this view cannot show them; `persistedActive`
 * is the closest signal when it disagrees with `active`.
 *
 * @param names - Priority-ordered canonical chain names
 * @param state - Persisted failover state, or null when unreadable
 * @param nowMs - Clock for window expiry
 */
export function buildHarnesses(
  names: string[],
  state: OverviewFailoverState | null,
  nowMs: number,
  source: OverviewHarnesses["source"],
  /** Harness name → start (epoch ms) of its most recent succeeded run. */
  lastSuccessAt: Record<string, number> = {},
): OverviewHarnesses {
  const startCooldowns = state?.startCooldowns ?? {};
  const reservePercent = normalizeQuotaReservePercent(
    state?.quotaReservePercent ?? DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
  );
  const quotaByHarness = new Map<string, ReturnType<typeof evaluateQuota>>();
  const quotaOf = (name: string) => {
    if (quotaByHarness.has(name)) return quotaByHarness.get(name);
    const assessment = evaluateQuota(state?.quotas?.[name], reservePercent, nowMs);
    quotaByHarness.set(name, assessment);
    return assessment;
  };
  const limitedUntil = (name: string): number | undefined => {
    const until = state?.rateLimits[name];
    return until !== undefined && until > nowMs ? until : undefined;
  };
  const quotaUntil = (name: string): number | undefined => {
    const assessment = quotaOf(name);
    if (!assessment?.blocked || assessment.blockedUntilMs === undefined) return undefined;
    return assessment.blockedUntilMs > nowMs ? assessment.blockedUntilMs : undefined;
  };
  const usageBlockedUntil = (name: string): number | undefined => {
    const limit = limitedUntil(name);
    const quota = quotaUntil(name);
    if (limit === undefined) return quota;
    return quota === undefined ? limit : Math.max(limit, quota);
  };
  const activeIndex = state
    ? Math.max(
        0,
        names.findIndex((name) => usageBlockedUntil(name) === undefined),
      )
    : -1;
  const cooldownUntil = (name: string): number | undefined => {
    const until = startCooldowns[name];
    return until !== undefined && until > nowMs ? until : undefined;
  };
  const blockedUntil = (name: string): number | undefined => {
    const usage = usageBlockedUntil(name);
    const cooldown = cooldownUntil(name);
    if (usage === undefined) return cooldown;
    return cooldown === undefined ? usage : Math.max(usage, cooldown);
  };
  const allExhausted =
    state !== null && names.length > 0 && names.every((name) => blockedUntil(name) !== undefined);
  const startFailurePause =
    allExhausted && names.some((name) => usageBlockedUntil(name) === undefined);
  // An elapsed window is not proof the quota is back: only a run that
  // succeeded after the limit was hit confirms it.
  const unconfirmedLimit = (name: string) => {
    const last = state?.lastLimits?.[name];
    if (!last || last.untilMs > nowMs || nowMs - last.untilMs > UNCONFIRMED_LIMIT_LOOKBACK_MS) {
      return undefined;
    }
    const success = lastSuccessAt[name];
    return success !== undefined && success >= last.hitAt ? undefined : last;
  };
  const entries = names.map((name, index): OverviewHarnessEntry => {
    const until = limitedUntil(name);
    const usageUntil = usageBlockedUntil(name);
    const quotaAssessment = quotaOf(name);
    const quota = quotaAssessment ? toHarnessQuotaStatus(quotaAssessment) : undefined;
    const unconfirmed = usageUntil === undefined ? unconfirmedLimit(name) : undefined;
    const shortWindow =
      until !== undefined && isUnconfirmedWindow(state?.limitStates?.[name], until);
    return {
      name,
      priority: index,
      known: getHarness(name) !== undefined,
      active: index === activeIndex,
      state:
        state === null
          ? "unknown"
          : usageUntil !== undefined
            ? "limited"
            : unconfirmed
              ? "unconfirmed"
              : "healthy",
      limitedUntil: usageUntil,
      ...(shortWindow ? { unconfirmed: true, recheckAt: until } : {}),
      lastLimitedAt: unconfirmed?.hitAt,
      limitEndedAt: unconfirmed?.untilMs,
      ...(quota ? { quota } : {}),
    };
  });
  return {
    source,
    entries,
    active: activeIndex >= 0 ? (names[activeIndex] ?? null) : null,
    persistedActive: state?.activeHarness ?? undefined,
    allExhausted,
    resumesAt: allExhausted ? Math.min(...names.map((name) => blockedUntil(name)!)) : undefined,
    ...(startFailurePause ? { startFailurePause } : {}),
    stateAvailable: state !== null,
  };
}

/** Tracker sources the worker polls, with their cursor freshness. */
export function buildTrackers(
  config: WorkspaceConfig | null,
  cursors: { source: string; cursorValue: string; updatedAt: number }[],
): OverviewTrackers {
  if (!config) return { mode: "none", sources: [] };
  const bySource = new Map(cursors.map((cursor) => [cursor.source, cursor]));
  const withCursor = (
    source: Omit<OverviewTrackerSource, "lastPolledAt" | "cursorValue">,
  ): OverviewTrackerSource => {
    const cursor = bySource.get(source.cursorSource);
    return { ...source, lastPolledAt: cursor?.updatedAt, cursorValue: cursor?.cursorValue };
  };
  const pollIntervalSeconds = config.defaults.pollIntervalSeconds;
  if (config.teams.length > 0) {
    return {
      mode: "teams",
      pollIntervalSeconds,
      sources: config.teams.map((team) =>
        withCursor({
          team: team.name,
          tracker: team.tracker,
          taskQuery: team.taskQuery,
          repo: team.repo,
          cursorSource: `${team.tracker}:${team.name}`,
        }),
      ),
    };
  }
  if (config.defaults.tracker && config.defaults.taskQuery) {
    return {
      mode: "defaults",
      pollIntervalSeconds,
      sources: [
        withCursor({
          tracker: config.defaults.tracker,
          taskQuery: config.defaults.taskQuery,
          cursorSource: config.defaults.tracker,
        }),
      ],
    };
  }
  return { mode: "none", pollIntervalSeconds, sources: [] };
}

/** Start time of each harness's most recent succeeded run. */
export function lastSuccessByHarness(
  runs: { harness?: string; status: string; startedAt: number }[],
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const run of runs) {
    if (run.status !== "succeeded" || !run.harness) continue;
    result[run.harness] = Math.max(result[run.harness] ?? 0, run.startedAt);
  }
  return result;
}

/**
 * Build the `GET /api/overview` body.
 *
 * @param data - Dashboard data source
 * @param nowMs - Clock (tests)
 * @param startCooldowns - Live start-failure cooldowns; the in-process worker's
 *   when the dashboard is embedded in it, none for a standalone dashboard
 */
export function buildOverview(
  data: DashboardData,
  nowMs: number = Date.now(),
  startCooldowns: Record<string, number> = getWorkerFailover()?.startCooldowns() ?? {},
): OverviewResponse {
  const configPath = workspaceConfigPath(data.workspaceDir);
  const load = loadDashboardWorkspaceConfig(configPath);
  const config = load.status === "ok" ? load.config : null;
  const chain = resolveHarnessChainSource(data.workspaceDir);
  // The worker persists failover state into its queue DB (the workspace DB in
  // fleet mode; the same file as run history for an embedded dashboard).
  const failover = readDashboardFailoverState(data.queueDbPath);
  const activity = data.getTaskActivity().runs;
  const worker = resolveWorkerStatus(data.workspaceDir);
  return {
    generatedAt: nowMs,
    worker,
    config: {
      status: load.status,
      path: configPath,
      error: load.status === "ok" ? undefined : load.error,
    },
    capacity: buildCapacity(
      activity.filter((run) => run.status === "in_progress"),
      config,
      worker,
    ),
    harnesses: buildHarnesses(
      parseHarnessList(chain.raw),
      failover
        ? {
            ...failover,
            startCooldowns,
            quotaReservePercent: normalizeQuotaReservePercent(
              config?.defaults.harnessQuotaReservePercent,
            ),
          }
        : null,
      nowMs,
      chain.source,
      lastSuccessByHarness(activity),
    ),
    trackers: buildTrackers(config, data.getCursors()),
  };
}

/** `GET /api/overview` — capacity, harness chain health, tracker freshness. */
export function handleOverview(data: DashboardData): ApiResponse {
  return { status: 200, body: buildOverview(data) };
}
