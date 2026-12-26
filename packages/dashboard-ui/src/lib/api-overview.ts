/** `/api/overview` response types (see packages/code/src/lib/observability/dashboard-overview.ts). */

import type { RunOrigin, WorkerStatus } from "@/lib/api";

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
  /** `max_concurrency_per_repo`; null without a valid config. */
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
  /** Unfinished (`in_progress`) runs. */
  running: number;
  /** `max_concurrency`; null without a valid config. */
  maxConcurrency: number | null;
  /** Runs holding a global slot: `running` without the ones in `waiting`. */
  slotRuns: number;
  /** PR jobs with a run record that still wait for a slot. */
  waiting: number;
  /** `slotRuns` exceeds `maxConcurrency`: more than the scheduler admits. */
  overCapacity: boolean;
  /** Configured repos first (config order), then unmatched run repos. */
  perRepo: OverviewRepoCapacity[];
  /** Running runs without any repo. */
  unattributed: number;
  runs: OverviewRunningRun[];
}

/**
 * `unknown` = persisted failover state could not be read. `unconfirmed` = the
 * last usage-limit window elapsed but no run has succeeded on the harness since,
 * so its quota may still be exhausted. A `limited` entry can also carry
 * `unconfirmed: true` for the short, text-only window that will be rechecked.
 */
export type OverviewHarnessState = "healthy" | "limited" | "unconfirmed" | "unknown";

export interface QuotaWindowUsage {
  window: string;
  label: string;
  utilization?: number;
  usedPercent?: number;
  resetsAt?: string;
  status?: string;
}

export interface HarnessQuotaStatus {
  observedAt: string;
  reservePercent: number;
  windows: QuotaWindowUsage[];
  summary: string;
  reserveReached?: boolean;
  blockedUntil?: string;
}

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
  /** When that limit window ended (epoch ms), only while `unconfirmed`. */
  limitEndedAt?: number;
  /** Latest reported quota windows, when the harness reports quota and it is fresh. */
  quota?: HarnessQuotaStatus;
}

export interface OverviewHarnesses {
  /** Where `AGENT_HARNESS` came from (workspace `.env` wins, like the worker). */
  source: "workspace_env" | "process_env" | "default";
  entries: OverviewHarnessEntry[];
  /** Highest-priority entry without an open window (primary when exhausted); null when unknown. */
  active: string | null;
  /** Active harness last persisted by the worker. */
  persistedActive?: string;
  /** No entry can start a run (usage limits, start cooldowns); new agent work is paused. */
  allExhausted: boolean;
  /** When the first entry becomes usable again while exhausted (epoch ms). */
  resumesAt?: number;
  /** Set while exhausted when a start-failure cooldown blocks an entry without a usage window. */
  startFailurePause?: boolean;
  /** False when persisted failover state could not be read. */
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
  mode: "teams" | "defaults" | "none";
  pollIntervalSeconds?: number;
  sources: OverviewTrackerSource[];
}

/** `GET /api/overview` body. */
export interface OverviewResponse {
  generatedAt: number;
  worker: WorkerStatus;
  config: { status: "ok" | "missing" | "invalid"; path: string; error?: string };
  capacity: OverviewCapacity;
  harnesses: OverviewHarnesses;
  trackers: OverviewTrackers;
}
