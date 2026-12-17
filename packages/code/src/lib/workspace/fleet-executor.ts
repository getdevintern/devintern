import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "fs";
import { basename } from "path";

import { isMarkdownFilePath } from "@devintern/task-trackers";

import { assertGitHubConnectionUsable } from "../code-host/github/reauth-guard";
import { TaskPollingAcquirer } from "../acquirers/task-polling";
import { runTaskViaCli, workerTaskArgs } from "../acquirers/run-task-cli";
import type { TaskExecutionResult, TaskPollOutcome } from "../acquirers/task-polling";
import type { ChangeDetector } from "../acquirers/change-detector";
import type { PickupGate } from "../worker/schedule";
import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";
import type { RunOutcomeHint } from "../worker/run-outcome-protocol";
import type { RoutingSkipStore } from "./state";
import { getWorkerFailover, runHarnessForRecording } from "../worker/failover";
import type { UsageLimitWaitOptions } from "../worker/harness-route";
import { clearUsageLimitWait, pruneUnpolledUsageLimitWaits } from "../state/usage-limit-waits";
import { usageLimitWaitFor, waitingHarnessFor } from "./usage-limit-resume";
import { createTaskSupervisor, JobNotStartedError } from "../worker/supervisor";
import { hostMemorySupervisorOptions } from "../worker/host-memory";
import type { TaskSupervisor } from "../worker/supervisor";
import { findRepo, findTeam, resolveWorkspacePipelinePath } from "./config";
import type { RepoConfig, TeamConfig, WorkspaceConfig } from "./config";
import { buildRepoRunEnv, buildTeamTaskEnv } from "./env";
import { repoHarnessWait, sourceHarnessBlockedUntil } from "./repo-harness";
import { effectiveRoutingRules, routeTask, routeTaskWithRules, toRoutableTask } from "./router";
import type { RoutableTask } from "./router";
import { RUN_ORIGIN_ENV } from "../observability/analytics";
import { AUTOMATION_ID_ENV } from "../automation/acquirer";
import { withoutPrFlags } from "../automation/config";
import { isAutomationsOnly } from "./worker-mode";
import { INJECTED_CREATED_AT_ENV, PICKUP_RUN_ID_ENV } from "../state/session-pickup";
import { actionedSourceKey } from "../task/actioned-state";
import { reportingHeldDeferral } from "../task/agent-session-report";
import { WORKER_REPORTS_DEFERRAL_ENV } from "../state/agent-sessions";
import { QUEUE_CLAIM_ENV } from "./queue-failure-reason";
import { workspaceDbPath } from "./paths";
import { RunStore } from "../state/run-recorder";
import { resolveRunIdentity } from "../task/run-identity";
import type { StackBase } from "../dependencies/gate";
import { encodeStackBaseEnv, STACKED_ON_ENV } from "../dependencies/stacked-base";
import { releaseSavedDeferredKeep, worktreeKeepReason } from "../utils/worktree-keep";
import { deferredSession } from "../state/agent-session-record";
import { failureFromError } from "../state/run-outcome";
import type { TrackerDependencyGate } from "./tracker-dependency-gate";
import type { AgentSelection } from "../agent/selection";
import { claimTask, findTaskClaim, tasksClaimedElsewhere } from "./task-claims";
import type { TaskClaim } from "./task-claims";

/** Cap the description snapshot read from an ad-hoc task file. */
const MAX_SETUP_FAILURE_DESCRIPTION = 20_000;

/**
 * Record a failed run for a task whose worktree setup failed before the task
 * subprocess (which normally owns the run record) could start.
 *
 * Best-effort: recording must never mask the setup failure itself.
 */
function recordSetupFailedRun(input: {
  dbPath: string;
  env: NodeJS.ProcessEnv;
  taskKey: string;
  repo: string;
  queueClaim?: string;
  /** Ad-hoc task markdown; its text becomes the run's title/description. */
  descriptionFile?: string;
  reason: string;
  /** The setup error, for the run's outcome class. */
  error?: unknown;
}): void {
  let store: RunStore | undefined;
  try {
    store = new RunStore(input.dbPath);
    const identity = resolveRunIdentity(input.env);
    const runId = store.createRun({
      origin: identity.origin,
      tracker: identity.tracker,
      team: identity.team,
      repo: input.repo,
      taskKey: input.taskKey,
      ...(input.queueClaim ? { queueClaim: input.queueClaim } : {}),
      ...(identity.automationId ? { automationId: identity.automationId } : {}),
    });
    if (input.descriptionFile && existsSync(input.descriptionFile)) {
      const description = readFileSync(input.descriptionFile, "utf8").slice(
        0,
        MAX_SETUP_FAILURE_DESCRIPTION,
      );
      store.setRunTicket(runId, { description });
    }
    store.finishRun(runId, "failed", input.reason, {
      failure: failureFromError(input.error ?? input.reason, "worktree_setup"),
    });
  } catch (error) {
    console.warn(
      `⚠️  could not record setup failure for ${input.taskKey}: ${(error as Error).message}`,
    );
  } finally {
    try {
      store?.close();
    } catch {
      // Closing a best-effort recorder must not mask the setup failure.
    }
  }
}

/** SIGTERM → SIGKILL grace for a stopped task; the `worker cancel` default. */
const STOP_GRACE_MS = 30_000;

/** Settle a stopped task's run `abandoned`, as `worker cancel` does. Best-effort. */
function abandonStoppedRun(dbPath: string, taskKey: string, notBefore: number): void {
  let runs: RunStore | undefined;
  try {
    runs = new RunStore(dbPath);
    runs.cancelRunForTask(taskKey, { reason: "stopped from Linear", notBefore });
  } catch (error) {
    console.warn(`⚠️  could not record the stop of ${taskKey}: ${(error as Error).message}`);
  } finally {
    runs?.close();
  }
}

/**
 * Bookkeeping once a task's process is gone: a task stopped from Linear has its
 * run abandoned, and a settled or withdrawn task stops waiting for a usage
 * limit (a shutdown drain keeps the wait).
 */
function settleStoppedOrWaiting(
  deps: { workspaceDir: string; team?: TeamConfig },
  options: { signal?: AbortSignal },
  run: {
    taskKey: string;
    startedAt: number;
    stopper: AbortController;
    result: TaskExecutionResult;
  },
): void {
  const dbPath = workspaceDbPath(deps.workspaceDir);
  if (run.stopper.signal.aborted) abandonStoppedRun(dbPath, run.taskKey, run.startedAt);
  const withdrawn = run.stopper.signal.aborted || options.signal?.aborted;
  if (withdrawn || (run.result !== "deferred" && run.result !== "interrupted")) {
    clearUsageLimitWait(dbPath, run.taskKey, deps.team?.name);
  }
}

/** Task shape the fleet acquirer needs (structural subset of `Task`). */
export interface FleetTask {
  key: string;
  updated?: string;
  labels?: string[];
  components?: string[];
}

/** Structural slice of {@link RepoManager} the acquirer uses (injectable). */
export interface RepoManagerLike {
  ensureBareClone(
    repo: RepoConfig,
    options?: { runEnv?: Record<string, string | undefined> },
  ): Promise<string>;
  fetch(
    repoName: string,
    options?: { timeoutMs?: number; runEnv?: Record<string, string | undefined> },
  ): Promise<void>;
  ensureBaseWorktree(repo: RepoConfig): Promise<string>;
  ensurePrJobWorktree(repo: RepoConfig): Promise<string>;
  createTaskWorktree(
    repo: RepoConfig,
    taskKey: string,
    options?: { reusePath?: string; takeOverBranch?: string },
  ): Promise<string>;
  removeTaskWorktree(repoName: string, worktreePath: string): Promise<void>;
  sweepStaleWorktrees(repoName: string, ttlDays: number): Promise<string[]>;
  /** Bound the debug worktrees kept for one task (optional for test fakes). */
  pruneTaskWorktrees?(
    repoName: string,
    taskKey: string,
    options: { keep: number; inUse?: ReadonlySet<string> },
  ): Promise<string[]>;
}

/**
 * Debug worktrees kept per task after failed or deferred runs. A task that
 * keeps failing the same way (an agent CLI that cannot start) would otherwise
 * leave one repository copy per attempt.
 */
export const MAX_DEBUG_WORKTREES_PER_TASK = 2;

/** Task worktrees a run in this process still owns; pruning never touches them. */
const activeTaskWorktrees = new Set<string>();

export interface WorkspaceTaskAcquirerDeps {
  config: WorkspaceConfig;
  workspaceDir: string;
  workerState: WorkerState;
  queue: WebhookQueue;
  skips: RoutingSkipStore;
  repoManager: RepoManagerLike;
  detector: ChangeDetector;
  searchTasks: (query: string) => Promise<{ tasks: FleetTask[] }>;
  /**
   * Actioned gate: `true` when a task already produced a PR and has not
   * changed since. Built by the workspace wiring with tracker access.
   */
  isTaskActionedUnchanged?: (taskKey: string, updated?: string) => Promise<boolean>;
  /**
   * Keys of this source's tickets a scheduled dashboard retry owns (pending
   * or running); the poller never starts them. See `heldTaskKeys` on
   * {@link TaskPollingAcquirer}.
   */
  heldTaskKeys?: () => ReadonlySet<string>;
  /**
   * Explicit actioned-ticket source key pinned into each task subprocess (see
   * `ACTIONED_SOURCE_ENV`), so the recorder and gate can never disagree.
   */
  actionedSource?: string;
  query: string | (() => string | undefined);
  intervalSeconds: number;
  /** Team source for multi-team workspaces; omitted in single-defaults mode. */
  team?: TeamConfig;
  /** Working-window gate (quiet hours); optional so tests can skip it. */
  gate?: PickupGate;
  verbose?: boolean;
  /** Task runner (injected for tests; defaults to the CLI subprocess). */
  runTask?: (
    taskKey: string,
    extraArgs: string[],
    opts: {
      cwd: string;
      env: Record<string, string | undefined>;
      signal?: AbortSignal;
      onOutcome?: (outcome: RunOutcomeHint) => void;
      isDraining?: () => boolean;
      onChildSpawn?: (pid: number) => void;
      harnessPin?: string;
      usageLimitWait?: UsageLimitWaitOptions;
    },
  ) => Promise<TaskExecutionResult>;
  /** Shared admission supervisor. A local instance is created only for focused tests. */
  supervisor?: TaskSupervisor;
  /**
   * Harness-chain gate: `true` when no chain entry can start a run (every entry
   * usage-limited or cooling down after a startup failure). Injected for tests;
   * defaults to the worker's failover controller.
   */
  isHarnessExhausted?: () => boolean;
  /**
   * Pinned-harness gate: epoch ms until which `harness` is usage-limited, or
   * `null` when it can run. A run pinned to one harness never fails over, so
   * it waits on that harness's own window rather than the chain's. Injected
   * for tests; defaults to the worker's failover controller.
   */
  harnessLimitedUntil?: (harness: string) => number | null;
  /**
   * Polling pause gate: resume time while every harness is usage-limited.
   * Injected for tests; defaults to the worker's failover controller.
   */
  harnessBlockedUntil?: () => number | undefined;
  /**
   * Native-blocker gate for this source's tickets (trackers whose capability
   * declares `dependencies`). A held-back ticket is reported `"waiting"` and
   * re-evaluated on the next poll.
   */
  dependencyGate?: TrackerDependencyGate;
  /** Called with the keys each poll search returned (clears stale waits). */
  onPolledTasks?: (keys: ReadonlySet<string>) => void;
}

/**
 * Per-task CLI args from `[defaults].worker_task_args`, else `--create-pr`.
 * An automations-only worker opens no PRs, so PR/review flags are dropped
 * (ad-hoc and retried tasks then commit locally without pushing).
 */
export function fleetTaskArgs(config: WorkspaceConfig): string[] {
  const raw = config.defaults.workerTaskArgs;
  const args = raw && raw.trim() ? raw.trim().split(/\s+/) : workerTaskArgs();
  return isAutomationsOnly(config) ? withoutPrFlags(args) : args;
}

/**
 * Give a task run its repo's `default_branch` as `--pr-target-branch` unless
 * the configured args already choose one.
 *
 * `RepoManager.createTaskWorktree` cuts the worktree from `origin/<branch>`, and
 * the pipeline cuts the feature branch from `options.prTargetBranch`; passing
 * the same branch keeps the worktree base, the feature branch, and the PR base
 * in agreement. An explicit flag stays authoritative.
 */
export function repoTaskArgs(args: string[], repo: RepoConfig): string[] {
  const branch = repo.defaultBranch;
  if (!branch) return args;
  if (args.some((arg) => arg === "--pr-target-branch" || arg.startsWith("--pr-target-branch="))) {
    return args;
  }
  return [...args, "--pr-target-branch", branch];
}

/**
 * Build the CLI args for an error-monitor remediation run.
 *
 * The monitor already qualified the error group, so the generic feasibility
 * pass is skipped. A remediation that concludes no code change is needed (the
 * issue was already fixed, is not reproducible, or belongs to the
 * environment) is a legitimate outcome: without `--allow-no-changes` delivery
 * fails the run with "Implementation was not committed", and that failure is
 * reported back to the same Sentry issue, inflating it and feeding the next
 * remediation attempt.
 */
export function errorMonitorTaskArgs(config: WorkspaceConfig): string[] {
  const args = fleetTaskArgs(config);
  const withClarity = args.includes("--skip-clarity-check")
    ? args
    : [...args, "--skip-clarity-check"];
  return withClarity.includes("--allow-no-changes")
    ? withClarity
    : [...withClarity, "--allow-no-changes"];
}

/**
 * Resolve the actioned-ticket source key for a workspace source/team.
 *
 * The polling gate and every executor path (poll, retry, relay) derive the key
 * here so the task subprocess's `DEVINTERN_ACTIONED_SOURCE` pin and the gate
 * can never disagree. `team` is the already-resolved team, if any.
 */
export function resolveActionedSource(config: WorkspaceConfig, team?: TeamConfig): string {
  return actionedSourceKey(team?.tracker ?? config.defaults.tracker, team?.name);
}

/**
 * Build the fleet task acquirer: detect-then-evaluate (reusing
 * {@link TaskPollingAcquirer}) with routing between evaluate and execute.
 *
 * Ambiguous/unrouted tasks are recorded as routing skips and count as
 * handled: the acquirer's dedupe keeps them out of the loop until the task
 * changes again — the same policy as failing tasks.
 */
export function createWorkspaceTaskAcquirer(deps: WorkspaceTaskAcquirerDeps): TaskPollingAcquirer {
  const {
    config,
    workerState,
    queue,
    detector,
    searchTasks,
    query,
    intervalSeconds,
    team,
    verbose,
  } = deps;
  const source = team ? `poll:${team.tracker}:${team.name}` : `poll:${config.defaults.tracker}`;
  const execute = createGatedFleetTaskExecutor(deps, {
    source,
    dependencyGate: deps.dependencyGate,
  });

  // The acquirer's executeTask only receives the task key; remember each
  // task's routing fields from the evaluate step of the same tick.
  const routables = new Map<string, RoutableTask>();

  const executeTask = (
    taskKey: string,
    onOutcome: (outcome: RunOutcomeHint) => void,
  ): Promise<TaskPollOutcome> =>
    execute(
      taskKey,
      routables.get(taskKey) ?? toRoutableTask({ key: taskKey, labels: [], components: [] }),
      onOutcome,
    );

  // One source can feed repos on different harness chains, so the source-wide
  // pause is not enough: judge each task by the repo it routes to.
  const isTaskHarnessBlocked = (taskKey: string): boolean => {
    const routable = routables.get(taskKey);
    return routable !== undefined && isRoutedAgentBlocked(deps, routable);
  };

  const supervisor = deps.supervisor;
  const capacity = supervisor
    ? () => {
        const stats = supervisor.stats();
        return { available: stats.available, inFlight: stats.running };
      }
    : undefined;

  return new TaskPollingAcquirer({
    trackerType: team ? `${team.tracker}:${team.name}` : config.defaults.tracker,
    query,
    intervalSeconds,
    detector,
    workerState,
    queue,
    gate: deps.gate,
    searchTasks: async (q) => {
      const startedAt = Date.now();
      const { tasks } = await searchTasks(q);
      const keys = new Set(tasks.map((task) => task.key));
      try {
        deps.onPolledTasks?.(keys);
        pruneUnpolledUsageLimitWaits(workspaceDbPath(deps.workspaceDir), {
          team: team?.name,
          keys,
          startedAt,
          isActive: (key) => findTaskClaim(deps.workspaceDir, team?.name, key) !== undefined,
        });
      } catch (error) {
        console.warn(`⚠️  could not refresh task waits: ${(error as Error).message}`);
      }
      routables.clear();
      for (const task of tasks) {
        routables.set(
          task.key,
          toRoutableTask({
            key: task.key,
            labels: task.labels ?? [],
            components: task.components ?? [],
          }),
        );
      }
      return { tasks };
    },
    executeTask,
    capacity,
    verbose,
    harnessBlockedUntil:
      deps.harnessBlockedUntil ??
      (() => sourceHarnessBlockedUntil(config, deps.workspaceDir, team)),
    isTaskHarnessBlocked,
    isTaskActionedUnchanged: deps.isTaskActionedUnchanged
      ? (task) => deps.isTaskActionedUnchanged!(task.key, task.updated)
      : undefined,
    heldTaskKeys: () =>
      new Set([
        ...(deps.heldTaskKeys?.() ?? []),
        ...tasksClaimedElsewhere(deps.workspaceDir, team?.name, source),
      ]),
  });
}

/** Routed-execution slice of {@link WorkspaceTaskAcquirerDeps}. */
export type FleetExecutorDeps = Pick<
  WorkspaceTaskAcquirerDeps,
  | "config"
  | "workspaceDir"
  | "skips"
  | "repoManager"
  | "runTask"
  | "team"
  | "supervisor"
  | "actionedSource"
  | "isHarnessExhausted"
  | "harnessLimitedUntil"
>;

/** Options for {@link createFleetTaskExecutor} / {@link createGatedFleetTaskExecutor}. */
export type FleetExecutorOptions = {
  extraArgs?: string[] | (() => string[]);
  repo?: string;
  runOrigin?: "worker" | "error_monitor" | "local";
  source?: string;
  /**
   * Task reference passed to the CLI subprocess when it differs from the
   * task key (e.g. an injected task's markdown file path). The key still
   * names the worktree and supervisor label.
   */
  taskRef?: string;
  /**
   * Run a retry targets (persisted on the scheduled-retry row). Threaded to
   * the task subprocess as `DEVINTERN_PICKUP_RUN_ID` so session pickup
   * resolves from that specific run.
   */
  pickupRunId?: number;
  /**
   * Enqueue time (epoch ms) of the injected row this run serves. Threaded to
   * the task subprocess as `DEVINTERN_INJECTED_CREATED_AT` so session pickup
   * only reopens a succeeded run of that same row.
   */
  injectedCreatedAt?: number;
  /** Unique queue execution whose run record should receive this outcome. */
  queueClaim?: string;
  /**
   * Team whose credentials a run without an acquiring team borrows (an
   * ad-hoc task for a repo with a fixed team, or `worker add --team`). Only
   * the credential layers apply; see {@link buildRepoRunEnv}. Ignored when
   * `deps.team` is set.
   */
  credentialTeam?: TeamConfig;
  /**
   * Called with the task child pid after it spawns. Used by the injected-task
   * queue to persist the pid for interrupt recovery.
   */
  onChildSpawn?: (pid: number) => void;
  /**
   * The caller posts the Linear agent session thought of a deferred run;
   * otherwise the executor does.
   */
  callerReportsDeferral?: boolean;
  /** Why a run was deferred before its task subprocess could start. */
  onDeferred?: (reason: "claimed" | "no_agent") => void;
  /** The supervisor rejected the run before it started (admission hold or drain). */
  onNotAdmitted?: () => void;
  /** Called when routing picks no single repo, before the task is skipped. */
  onUnrouted?: (reason: "ambiguous" | "unrouted") => void;
  /**
   * Native-blocker gate, run after routing and before any git or tracker
   * side effect. A ticket it holds back returns `"waiting"`; a stacked
   * verdict hands its base to the task subprocess via `STACKED_ON_ENV`.
   */
  dependencyGate?: TrackerDependencyGate;
  /**
   * Harness/model/effort chosen for this one task (an ad-hoc task's advanced
   * options). A harness pins the child to that agent and opts it out of the
   * failover chain, like a pinned automation.
   */
  agentSelection?: AgentSelection;
  /**
   * Caller-owned abort signal (a cancelled ad-hoc task). The supervisor's own
   * drain signal is combined with it, so either one stops the child.
   */
  signal?: AbortSignal;
  /**
   * `true` once the work was withdrawn (a stopped agent session). Checked up
   * to the moment the task process starts; a running task is left alone.
   */
  isCancelled?: () => boolean;
};

/** Combine the supervisor's drain signal with a caller's cancellation signal. */
function mergeAbortSignals(primary: AbortSignal, secondary?: AbortSignal): AbortSignal {
  if (!secondary) return primary;
  if (primary.aborted) return primary;
  if (secondary.aborted) return secondary;
  const controller = new AbortController();
  const forward = (source: AbortSignal) => () => {
    if (!controller.signal.aborted) controller.abort((source as { reason?: unknown }).reason);
  };
  const onPrimary = forward(primary);
  const onSecondary = forward(secondary);
  primary.addEventListener("abort", onPrimary, { once: true });
  secondary.addEventListener("abort", onSecondary, { once: true });
  // The combined signal never outlives the run; dropping listeners on abort is
  // enough, and the pipeline's child close settles the job.
  return controller.signal;
}

/**
 * Build the fleet execute step: route a task to its repo and run it in a
 * disposable worktree. Shared by the polling acquirer, the relay's task
 * evaluation, and the dashboard retry queue, which acquire tasks differently
 * but execute identically.
 *
 * Ambiguous/unrouted tasks are recorded as routing skips and count as
 * handled: dedupe keeps them out of the loop until the task changes again,
 * the same policy as failing tasks.
 *
 * @param deps - Routing, locking, and runner collaborators
 * @param options - `extraArgs` overrides the per-task CLI args (the retry
 *                  queue prepends `--force` to bypass the retry gate)
 */
export function createFleetTaskExecutor(
  deps: FleetExecutorDeps,
  options: Omit<FleetExecutorOptions, "dependencyGate"> = {},
): (
  taskKey: string,
  routable: RoutableTask,
  onOutcome?: (outcome: RunOutcomeHint) => void,
) => Promise<TaskExecutionResult> {
  const execute = createGatedFleetTaskExecutor(deps, options);
  return async (taskKey, routable, onOutcome) => {
    const result = await execute(taskKey, routable, onOutcome);
    // Only a dependency gate produces "waiting"; never report work that did
    // not start as done.
    return result === "waiting" ? "deferred" : result;
  };
}

/** Best-effort: drop a task's older debug worktrees beyond {@link MAX_DEBUG_WORKTREES_PER_TASK}. */
async function pruneDebugWorktrees(
  repoManager: RepoManagerLike,
  repoName: string,
  taskKey: string,
  scope: string,
): Promise<void> {
  if (!repoManager.pruneTaskWorktrees) return;
  try {
    const removed = await repoManager.pruneTaskWorktrees(repoName, taskKey, {
      keep: MAX_DEBUG_WORKTREES_PER_TASK,
      inUse: activeTaskWorktrees,
    });
    if (removed.length > 0) {
      console.log(
        `🧹 ${scope} removed ${removed.length} older debug worktree(s) of ${taskKey} ` +
          `(keeping the newest ${MAX_DEBUG_WORKTREES_PER_TASK})`,
      );
    }
  } catch (error) {
    console.warn(
      `⚠️  ${scope} could not prune old worktrees of ${taskKey}: ${(error as Error).message}`,
    );
  }
}

/** The acquiring team as the live config has it. */
function currentTeam(config: WorkspaceConfig, team: TeamConfig | undefined) {
  return team ? (findTeam(config, team.name) ?? team) : undefined;
}

/** Which repo a polled task belongs to, under its team's routing rules. */
function routeFleetTask(
  config: WorkspaceConfig,
  routable: RoutableTask,
  team: TeamConfig | undefined,
) {
  if (!team) return routeTask(routable, config);
  const rules = team.repo ? [] : effectiveRoutingRules(config, team.name);
  const onlyRepo = team.repo ?? (config.repos.length === 1 ? config.repos[0]!.name : undefined);
  return routeTaskWithRules(routable, rules, onlyRepo);
}

/**
 * Whether no agent a run may use can start now. A pinned run never fails over,
 * so only its own harness's window matters: a limited pin blocks it even when
 * the chain is free, and a free pin runs even when the chain is exhausted. An
 * unpinned run of a repo is judged by its own chain when it has one, else by
 * the worker's.
 */
function isAgentBlocked(
  deps: FleetExecutorDeps,
  pinnedHarness: string | undefined,
  run?: { repo: RepoConfig; team: TeamConfig | undefined },
): boolean {
  if (pinnedHarness) {
    const until = deps.harnessLimitedUntil
      ? deps.harnessLimitedUntil(pinnedHarness)
      : (getWorkerFailover()?.limitedUntil(pinnedHarness) ?? null);
    return until !== null;
  }
  const ownWait = run ? repoHarnessWait(run.repo, run.team, deps.workspaceDir) : undefined;
  if (ownWait !== undefined) return ownWait !== null;
  return deps.isHarnessExhausted?.() ?? getWorkerFailover()?.allExhausted() ?? false;
}

/**
 * {@link isAgentBlocked} for a task not yet started, judged by the repo it
 * routes to. An unrouted task is judged by its pin or the worker's chain.
 */
export function isRoutedAgentBlocked(
  deps: FleetExecutorDeps,
  routable: RoutableTask | undefined,
  pinnedHarness?: string,
): boolean {
  const team = currentTeam(deps.config, deps.team);
  const decision = routable ? routeFleetTask(deps.config, routable, team) : undefined;
  const repo = decision?.kind === "routed" ? findRepo(deps.config, decision.repo) : undefined;
  const pin =
    pinnedHarness ??
    (routable
      ? waitingHarnessFor(deps.config, deps.workspaceDir, {
          taskKey: routable.key,
          team: deps.team?.name,
        })
      : undefined);
  return isAgentBlocked(deps, pin, repo ? { repo, team } : undefined);
}

/** Environment of a routed run's task subprocess. */
function buildTaskChildEnv(
  deps: FleetExecutorDeps,
  options: FleetExecutorOptions,
  run: { repo: RepoConfig; team: TeamConfig | undefined; stackedOn: StackBase | undefined },
) {
  const { config, workspaceDir } = deps;
  const { repo, team, stackedOn } = run;
  // Read per run so a live-reloaded `[defaults].pipeline_file` applies to
  // subsequent tasks.
  const pipelineDefaultFile = config.defaults.pipelineFile
    ? resolveWorkspacePipelinePath(workspaceDir, config.defaults.pipelineFile)
    : undefined;
  const envOptions = {
    actionedSource: deps.actionedSource,
    pipelineDefaultFile,
    agentSelection: options.agentSelection,
  };
  const env = team
    ? buildTeamTaskEnv(repo, team, workspaceDir, envOptions)
    : buildRepoRunEnv(repo, options.credentialTeam, workspaceDir, envOptions);
  if (options.runOrigin === "local") {
    // An injected task is never an automation run. A marker leaked from the
    // worker's parent env would make the pipeline record a `scheduled`
    // origin/automationId, which no longer matches the local scope startup
    // recovery looks runs up by.
    delete env[AUTOMATION_ID_ENV];
  }
  return {
    ...env,
    [WORKER_REPORTS_DEFERRAL_ENV]: "1",
    [RUN_ORIGIN_ENV]: options.runOrigin ?? "worker",
    [QUEUE_CLAIM_ENV]: options.queueClaim,
    // Always set (possibly to undefined) so a value never leaks from the
    // worker's own environment into an unstacked run.
    [STACKED_ON_ENV]: stackedOn ? encodeStackBaseEnv(stackedOn) : undefined,
    ...(options.pickupRunId !== undefined
      ? { [PICKUP_RUN_ID_ENV]: String(options.pickupRunId) }
      : {}),
    ...(options.injectedCreatedAt !== undefined
      ? { [INJECTED_CREATED_AT_ENV]: String(options.injectedCreatedAt) }
      : {}),
  };
}

/**
 * Remove a finished run's worktree, or keep it when it is needed: for
 * debugging a failed run, or because it holds work that could not be pushed.
 */
async function settleTaskWorktree(
  repoManager: RepoManagerLike,
  worktree: { repo: string; path: string; taskKey: string },
  scope: string,
  result: TaskExecutionResult,
): Promise<void> {
  const { repo, path, taskKey } = worktree;
  // Work a deferred run left here may have been committed by this run.
  await releaseSavedDeferredKeep(path);
  // A retry-gate skip is a clean outcome: no run was started, so the
  // disposable worktree holds no work to debug.
  if (result !== true && result !== "skipped") {
    console.warn(`⚠️  ${scope} keeping worktree for debugging: ${path}`);
    await pruneDebugWorktrees(repoManager, repo, taskKey, scope);
    return;
  }
  // An escalated run also exits 0; one whose unfinished work could not be
  // pushed marks its worktree to be kept (see preserve-work.ts).
  const keepReason = await worktreeKeepReason(path);
  if (keepReason) {
    console.warn(
      `⚠️  ${scope} keeping worktree with ${taskKey}'s unsaved work: ${path} (${keepReason})`,
    );
    return;
  }
  await repoManager.removeTaskWorktree(repo, path);
}

/**
 * Worktree options for a retry of a run a usage limit interrupted: its agent
 * session can only be continued from the directory it ran in. Work that run
 * could not commit is taken over in place only for the harness that can
 * resume the session; other harnesses get it through the stash carry-over.
 */
function interruptedSessionWorktree(
  workspaceDir: string,
  taskKey: string,
  pinnedHarness: string | undefined,
  env: Record<string, string | undefined>,
): { reusePath?: string; takeOverBranch?: string } {
  const harness = runHarnessForRecording(pinnedHarness, env);
  const session = deferredSession(workspaceDbPath(workspaceDir), taskKey, harness);
  if (!session) return {};
  return {
    reusePath: session.cwd,
    ...(session.harness === harness && session.branch ? { takeOverBranch: session.branch } : {}),
  };
}

/** Fetch a routed run's repository and create the worktree it runs in. */
async function prepareTaskWorktree(
  deps: FleetExecutorDeps,
  options: FleetExecutorOptions,
  run: {
    taskKey: string;
    repo: RepoConfig;
    pinnedHarness: string | undefined;
    env: ReturnType<typeof buildTaskChildEnv>;
  },
): Promise<string> {
  const { workspaceDir, repoManager } = deps;
  const { taskKey, repo, pinnedHarness, env } = run;
  try {
    await assertGitHubConnectionUsable(repo.remote, env);
    await repoManager.ensureBareClone(repo, { runEnv: env });
    await repoManager.fetch(repo.name, { runEnv: env });
    return await repoManager.createTaskWorktree(
      repo,
      taskKey,
      interruptedSessionWorktree(workspaceDir, taskKey, pinnedHarness, env),
    );
  } catch (error) {
    // The task subprocess records the run, so a failure before it spawns
    // would otherwise leave no run: the task would be invisible in the
    // dashboard and its queue row would keep only a generic reason. Record
    // the attempt here instead.
    recordSetupFailedRun({
      dbPath: workspaceDbPath(workspaceDir),
      env,
      taskKey,
      repo: repo.name,
      queueClaim: options.queueClaim,
      descriptionFile: options.runOrigin === "local" ? options.taskRef : undefined,
      reason: `Worktree setup failed: ${(error as Error).message}`,
      error,
    });
    throw error;
  }
}

/**
 * {@link createFleetTaskExecutor} with an optional native-blocker gate
 * (`options.dependencyGate`): a held-back ticket resolves to `"waiting"`.
 * `onOutcome` receives the status a cleanly exited run recorded.
 *
 * A ticket another run already holds (see `task-claims.ts`) resolves to
 * `"deferred"` without starting, and a cancelled one to `"interrupted"`.
 */
export function createGatedFleetTaskExecutor(
  deps: FleetExecutorDeps,
  options: FleetExecutorOptions = {},
): (
  taskKey: string,
  routable: RoutableTask,
  onOutcome?: (outcome: RunOutcomeHint) => void,
) => Promise<TaskPollOutcome> {
  const { config, workspaceDir, skips, repoManager } = deps;
  const runTask = deps.runTask ?? runTaskViaCli;
  const supervisor =
    deps.supervisor ??
    createTaskSupervisor(
      {
        maxConcurrency: config.workspace.execution.maxConcurrency,
        maxConcurrencyPerRepo: config.workspace.execution.maxConcurrencyPerRepo,
      },
      hostMemorySupervisorOptions(),
    );

  const sourceOf = (team: TeamConfig | undefined) =>
    options.source ?? options.runOrigin ?? (team ? `poll:${team.name}` : "worker");

  const execute = async (
    taskKey: string,
    routable: RoutableTask,
    claim: TaskClaim,
    onOutcome?: (outcome: RunOutcomeHint) => void,
  ): Promise<TaskPollOutcome> => {
    // Read per run: live config reloads must apply to subsequent work.
    // Explicit overrides can also be factories (dashboard retries prepend
    // `--force` while still following live worker_task_args).
    const configuredArgs = options.extraArgs;
    const extraArgs =
      typeof configuredArgs === "function"
        ? configuredArgs()
        : (configuredArgs ?? fleetTaskArgs(config));
    const team = currentTeam(config, deps.team);
    const decision = options.repo
      ? { kind: "routed" as const, repo: options.repo, matchedRules: [] }
      : routeFleetTask(config, routable, team);
    const scope = team ? `[fleet:${team.name}]` : "[fleet]";

    if (decision.kind !== "routed") {
      const candidates = decision.kind === "ambiguous" ? decision.candidates : [];
      skips.record({
        taskKey,
        reason: decision.kind,
        candidates,
        team: team?.name,
        taskUpdated: undefined,
      });
      console.warn(
        decision.kind === "ambiguous"
          ? `⚠️  ${scope} ${taskKey} matches rules for multiple repos (${candidates.join(", ")}); skipping - fix the routing rules. Recorded in routing skips.`
          : `⚠️  ${scope} ${taskKey} matches no routing rule; skipping. Recorded in routing skips.`,
      );
      options.onUnrouted?.(decision.kind);
      // Handled: dedupe keeps it out until the task is updated again.
      return true;
    }

    const repo = findRepo(config, decision.repo);
    if (!repo) {
      // Config validation makes this unreachable; guard anyway.
      console.error(`❌ ${scope} routed ${taskKey} to unknown repo "${decision.repo}"`);
      return false;
    }

    // Defer before touching git: when the whole harness chain is usage-limited
    // or cooling down, the CLI child would exit without starting work, yet the
    // worktree created for it is kept "for debugging". Poll retries would then
    // leak one disposable worktree per tick until the limit window ends.
    // A repo or team with its own harness chain is judged by that chain.
    // A task waiting for the harness a usage limit interrupted is gated like a pin.
    const settingTeam = team ?? options.credentialTeam;
    const harness = usageLimitWaitFor(deps, options, { taskKey, repo, team: settingTeam });
    const { pinnedHarness } = harness;
    if (isAgentBlocked(deps, pinnedHarness, { repo, team: settingTeam })) {
      options.onDeferred?.("no_agent");
      return "deferred";
    }

    let stackedOn: StackBase | undefined;
    if (options.dependencyGate) {
      const gate = await options.dependencyGate(taskKey, repo.name);
      if (gate.kind !== "ready") return "waiting";
      stackedOn = gate.stackedOn;
    }

    try {
      return await supervisor.schedule({
        id: randomUUID(),
        source: sourceOf(team),
        repo: repo.name,
        kind: "task",
        label: taskKey,
        checkoutClass: "task_worktree",
        run: async (signal) => {
          if (options.isCancelled?.()) return "interrupted";
          const childEnv = buildTaskChildEnv(deps, options, { repo, team, stackedOn });

          const worktree = await prepareTaskWorktree(deps, options, {
            taskKey,
            repo,
            pinnedHarness,
            env: childEnv,
          });
          if (options.isCancelled?.()) {
            // A taken-over worktree still holds a deferred run's uncommitted work.
            if (!(await worktreeKeepReason(worktree))) {
              await repoManager.removeTaskWorktree(repo.name, worktree);
            }
            return "interrupted";
          }
          // Error-monitor and file-based runs are keyed by their task file.
          const label = isMarkdownFilePath(taskKey) ? basename(taskKey, ".md") : taskKey;
          console.log(`🏗️  ${scope} ${label} → ${repo.name} (${worktree})`);
          const stopper = new AbortController();
          claim.stop = () => stopper.abort({ cancelGraceMs: STOP_GRACE_MS });
          claim.started = true;
          const startedAt = Date.now();

          activeTaskWorktrees.add(worktree);
          let ok: TaskExecutionResult;
          try {
            const deferral = {
              taskKey,
              env: childEnv,
              dbPath: workspaceDbPath(workspaceDir),
              callerReports: options.callerReportsDeferral,
            };
            ok = await reportingHeldDeferral(deferral, () =>
              runTask(options.taskRef ?? taskKey, repoTaskArgs(extraArgs, repo), {
                cwd: worktree,
                env: childEnv,
                signal: mergeAbortSignals(
                  signal,
                  mergeAbortSignals(stopper.signal, options.signal),
                ),
                isDraining: () => supervisor.isDraining(),
                ...(options.onChildSpawn ? { onChildSpawn: options.onChildSpawn } : {}),
                ...(onOutcome ? { onOutcome } : {}),
                ...harness.runOptions,
              }),
            );
          } finally {
            activeTaskWorktrees.delete(worktree);
          }

          settleStoppedOrWaiting(deps, options, { taskKey, startedAt, stopper, result: ok });
          const finished = { repo: repo.name, path: worktree, taskKey };
          await settleTaskWorktree(repoManager, finished, scope, ok);
          return ok;
        },
      });
    } catch (error) {
      if (error instanceof JobNotStartedError) {
        options.onNotAdmitted?.();
        return "deferred";
      }
      console.error(
        `❌ ${scope} ${taskKey} failed in repo "${repo.name}": ${(error as Error).message}`,
      );
      return false;
    }
  };

  return async (taskKey, routable, onOutcome) => {
    const held = claimTask(workspaceDir, deps.team?.name, taskKey, sourceOf(deps.team));
    if (!held) {
      options.onDeferred?.("claimed");
      return "deferred";
    }
    try {
      return await execute(taskKey, routable, held.claim, onOutcome);
    } finally {
      held.release();
    }
  };
}
