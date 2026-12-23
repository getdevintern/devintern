/**
 * Options of the injected-task queue acquirer (`injected-acquirer.ts`).
 */

import type { DependencyPr, MergeStateAnswer } from "../dependencies/gate";
import type { TaskExecutionResult } from "../acquirers/task-polling";
import type { InjectedTask, InjectedTaskStore } from "../state/injected-tasks";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";

/** A dependency PR whose merge state must be asked of the code host. */
export interface UnknownMergeStateLookup {
  /**
   * Repo the dependency PR lives in: the dependency's own repo, which is the
   * dependent's repo except for a cross-repo dependency. Its credentials
   * (team/env) are the ones the lookup must use.
   */
  repo: string;
  taskKey: string;
  pr: DependencyPr;
}

export interface InjectedTaskAcquirerOptions {
  store: InjectedTaskStore;
  /** Shared workspace queue DB, for best-effort failed-run diagnostics. */
  runDbPath?: string;
  /** Run one claimed task through the fleet executor. */
  execute: (
    task: InjectedTask,
    queueClaim: string,
    options?: {
      signal?: AbortSignal;
      onOutcome?: (outcome: RunOutcomeHint) => void;
      /** The run was rejected before it started because admissions are blocked. */
      onNotAdmitted?: () => void;
    },
  ) => Promise<TaskExecutionResult>;
  intervalSeconds: number;
  /**
   * Global agent concurrency cap. Claim at most this many injected tasks at
   * once so this queue cannot start more work than the worker allows.
   * Defaults to unbounded (tests and single-source callers). The function form
   * is read on every claim, so a reloaded `max_concurrency` applies live.
   */
  maxConcurrency?: number | (() => number);
  /**
   * Per-repository agent concurrency cap. A task for a saturated repo stays
   * pending while other repos can still start. Defaults to unbounded. The
   * function form is read on every claim (live `max_concurrency_per_repo`).
   */
  maxConcurrencyPerRepo?: number | (() => number);
  /** Rows of a held repository (one that needs a paid license) stay pending. */
  isRepoHeld?: (repo: string) => boolean;
  /**
   * Whether a graceful shutdown drain has begun. The pipeline reports a drain
   * abort as `"interrupted"`; this is the fallback for an executor that throws
   * instead, whose rows must then be left `running` for startup recovery rather
   * than settled `failed`.
   */
  isDraining?: () => boolean;
  /**
   * Whether the worker is not starting new jobs (restart or update hold, or a
   * shutdown drain). No row is claimed meanwhile; dependency checks continue.
   */
  admissionsBlocked?: () => boolean;
  /**
   * Whether the harness chain is exhausted (usage-limited or cooling down).
   * A paused drain leaves every row pending instead of claiming, running, and
   * requeueing it on each interval tick, which otherwise floods the log with
   * identical `running`/`deferred` lines for the whole limit window.
   * Defaults to the process-wide worker failover state.
   */
  isPaused?: () => boolean;
  /**
   * Epoch ms until which `harness` is usage-limited, or `null` when it can
   * run. A row pinned to a harness never fails over, so it is gated on this
   * window instead of {@link isPaused}: it waits for the reset (without using
   * its deferral budget) while limited, and still runs while the chain is
   * exhausted but its harness is free. Defaults to the worker failover state.
   */
  harnessLimitedUntil?: (harness: string) => number | null;
  /**
   * Harness a row waits for after a usage limit interrupted it
   * (`usage_limit_resume = "wait"`), or undefined. While that harness is
   * limited the row is gated like a pin and uses none of its deferral budget.
   */
  waitingHarness?: (task: InjectedTask) => string | undefined;
  /**
   * State of an unpinned row's own repo/team harness chain: `undefined` when
   * it follows the worker's chain (and {@link isPaused}), `null` when it can
   * run, else when it can. Gated like a pin.
   */
  ownChainWait?: (task: InjectedTask) => number | null | undefined;
  /** Consecutive-deferral budget (defaults to `MAX_INJECTED_DEFERRALS`). */
  maxDeferrals?: number;
  /** Backoff after a deferral (defaults to `injectedDeferBackoffMs`). */
  deferBackoffMs?: (deferCount: number) => number;
  /**
   * Ask the code host whether a dependency PR merged or closed, and record
   * the answer in the PR registry (`agent_prs`) where it has a row. Called for
   * PRs the gate is waiting on: closed with an unknown reason, or still `open`
   * locally (no poller may be watching it, or the registry may not know it),
   * at most once per `MERGE_STATE_LOOKUP_COOLDOWN_MS` per PR. The
   * acquirer also remembers a `merged`/`closed` answer itself, so a PR without
   * a registry row still unblocks. Return `null` while the PR is open or when
   * the host cannot tell; the dependent keeps waiting.
   */
  resolveMergeState?: (lookup: UnknownMergeStateLookup) => Promise<MergeStateAnswer | null>;
  /**
   * Resolve a branch's current head SHA on the repo's remote (freshly
   * fetched). A stacked task records its base's head when its run starts, so
   * the first restack after the base is rewritten (amended, rebased) strips
   * exactly the commits the task was built on. Unset or failing: nothing is
   * recorded and the restack falls back to the merge base.
   */
  resolveBranchHead?: (repo: string, branch: string) => Promise<string | null>;
  /**
   * Set when the worker cannot honor dependencies (automations-only mode).
   * A pending row with dependencies (e.g. enqueued before the mode changed)
   * is then held `blocked` with this reason instead of gated, and no code-host
   * lookup is made for it.
   */
  dependenciesUnsupported?: string;
  /**
   * Whether a repo is still registered in the live workspace config. A
   * cross-repo dependency whose repo was removed can never be tracked, so an
   * unsatisfied one blocks its dependent. Unset: every repo counts as registered.
   */
  isRepoRegistered?: (repo: string) => boolean;
  /** Per-lookup timeout (defaults to `MERGE_STATE_LOOKUP_TIMEOUT_MS`; tests). */
  mergeStateLookupTimeoutMs?: number;
  /** Clock for claims and backoff (tests). */
  now?: () => number;
  /**
   * Default grace between SIGTERM and SIGKILL when a running task is
   * cancelled (default 30 s). The owning worker aborts the child; the child's
   * pipeline performs the process-group signals.
   */
  cancelGraceMs?: number;
  verbose?: boolean;
}
