/**
 * Task sources of the fleet worker: the `worker add` drain, error monitors,
 * and the tracker task pollers. Each builder reads the live config and
 * registers its reload and shutdown work on the worker runtime.
 */

import { mkdirSync } from "fs";
import { join } from "path";

import type { Acquirer } from "../../worker";
import { parseEnvInteger } from "../config/env-integer";
import { AutomationStateStore } from "../automation/state";
import type { InjectedTaskStore } from "../state/injected-tasks";
import type { ScheduledRetryStore } from "../state/run-retry";
import type { WorkerState } from "../state/worker-state";
import { createTaskActionedGate } from "../task/actioned-state";
import type { SentryPollTarget } from "../relay/sentry-events";
import { getWorkerFailover } from "../worker/failover";
import { getOpenPrLimiter } from "../worker/open-pr-limit";
import { isRepoHeld } from "../worker/repo-access";
import type { PickupGate } from "../worker/schedule";
import type { TaskSupervisor } from "../worker/supervisor";
import { writeSecretFile } from "../utils/secret-file";
import { createOpenFixPrLookup, errorMonitorTaskFileStem } from "./error-monitor-fix-pr";
import { findRepo, findTeam, requireInjectedTaskTeam, resolveCredentialTeam } from "./config";
import type { WorkspaceConfig } from "./config";
import { buildErrorMonitorEnv } from "./env";
import { queuedHarnessWait, queuedRunEnv } from "./repo-harness";
import { waitingHarnessFor } from "./usage-limit-resume";
import type { FleetSourceRuntime } from "./fleet-event-acquirers";
import { createDependencyMergeStateResolver } from "./dependency-merge-state";
import {
  createFleetTaskExecutor,
  createWorkspaceTaskAcquirer,
  errorMonitorTaskArgs,
  fleetTaskArgs,
  resolveActionedSource,
} from "./fleet-executor";
import type { FleetExecutorDeps, RepoManagerLike } from "./fleet-executor";
import { InjectedTaskAcquirer, INJECTED_TASK_SOURCE } from "./injected-acquirer";
import { opensPr } from "./open-pr-admission";
import { workspaceDbPath } from "./paths";
import { toRoutableTask } from "./router";
import { remoteHead } from "./stacked-pr-acquirer";
import type { WorkspaceState } from "./state";
import { trackerDependencyDeps } from "./tracker-dependency-gate";
import type { TrackerDependencyGate } from "./tracker-dependency-gate";
import { injectedDependenciesUnsupported, polledErrorMonitors } from "./worker-mode";
import type { WorkerRuntime } from "./worker-runtime";

/**
 * Live harness-chain pause state for the short-interval drains: while every
 * chain entry is usage-limited or cooling down, claiming a row would only
 * requeue it and log the same pair of lines on each tick.
 */
export function isHarnessChainPaused(): boolean {
  return getWorkerFailover()?.allExhausted() ?? false;
}

/**
 * Build the `worker add` drain acquirer: claims durable injected rows and runs
 * each through the fleet executor, pinned to the repo the row names. Ad-hoc
 * tasks drain on the same short interval as retries and run through the normal
 * pipeline (which inherits `[defaults].worker_task_args`, e.g. `--create-pr`).
 *
 * @param workerState - PR registry; when given, the dependency gate can ask
 *   GitHub whether a closed dependency PR merged and record the answer there
 */
export function buildInjectedTaskAcquirer(
  deps: FleetExecutorDeps,
  store: InjectedTaskStore,
  verbose?: boolean,
  workerState?: Pick<WorkerState, "markAgentPrClosed">,
): InjectedTaskAcquirer {
  // Automations-only: no task opens a PR, so dependent rows are held blocked
  // and nothing asks the code host about dependency PRs or stack bases.
  const dependenciesUnsupported = injectedDependenciesUnsupported(deps.config);
  return new InjectedTaskAcquirer({
    store,
    ...(dependenciesUnsupported
      ? { dependenciesUnsupported }
      : {
          resolveMergeState: workerState
            ? createDependencyMergeStateResolver({
                config: deps.config,
                workspaceDir: deps.workspaceDir,
                workerState,
              })
            : undefined,
          resolveBranchHead: (repo: string, branch: string) =>
            remoteHead(deps.config, deps.workspaceDir, deps.repoManager, repo, branch),
          // Live config: a reload that removes a dependency's repo blocks its
          // cross-repo dependents instead of leaving them waiting forever.
          isRepoRegistered: (repo: string) =>
            deps.config.repos.some((candidate) => candidate.name === repo),
        }),
    runDbPath: workspaceDbPath(deps.workspaceDir),
    execute: async (task, queueClaim, options) => {
      // Async so a team the live config no longer resolves rejects the run.
      const credentialTeam = requireInjectedTaskTeam(deps.config, task.repo, task.team);
      return createFleetTaskExecutor(deps, {
        extraArgs: () => fleetTaskArgs(deps.config),
        repo: task.repo,
        ...(credentialTeam ? { credentialTeam } : {}),
        source: INJECTED_TASK_SOURCE,
        runOrigin: "local",
        queueClaim,
        // Session pickup only reopens a succeeded run of this same row.
        injectedCreatedAt: task.createdAt,
        // The CLI resolves the local markdown file; the key still names the worktree.
        taskRef: task.taskFile,
        // Harness/model/effort picked for this task (dashboard advanced options).
        ...(task.agent ? { agentSelection: task.agent } : {}),
        // A cancellation request aborts this run's child from the acquirer.
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.onNotAdmitted ? { onNotAdmitted: options.onNotAdmitted } : {}),
        // Persist the detached child pid for hard-kill startup recovery.
        onChildSpawn: (pid) => {
          if (!store.isClosed()) store.setChildPid(task.id, pid);
        },
      })(
        task.taskKey,
        toRoutableTask({ key: task.taskKey, labels: [], components: [] }),
        options?.onOutcome,
      );
    },
    intervalSeconds: parseEnvInteger("WORKER_INJECTED_INTERVAL_SECONDS", 5, { min: 1 }),
    // Read on every claim: `config` is the live instance reloads mutate, so a
    // reloaded max_concurrency / max_concurrency_per_repo applies to the next
    // claim (tasks already running are never cancelled).
    maxConcurrency: () => deps.config.workspace.execution.maxConcurrency,
    maxConcurrencyPerRepo: () => deps.config.workspace.execution.maxConcurrencyPerRepo,
    isRepoHeld,
    isDraining: () => deps.supervisor?.isDraining() ?? false,
    admissionsBlocked: () => deps.supervisor?.admissionsBlocked() ?? false,
    isPaused: isHarnessChainPaused,
    ownChainWait: (task) => queuedHarnessWait(deps.config, deps.workspaceDir, task),
    runEnv: (task) => queuedRunEnv(deps.config, deps.workspaceDir, task),
    waitingHarness: (task) => {
      const credentials = resolveCredentialTeam(deps.config, task.repo, task.team);
      return waitingHarnessFor(deps.config, deps.workspaceDir, {
        taskKey: task.taskKey,
        settingTeam: credentials.ok ? credentials.team?.name : undefined,
      });
    },
    verbose,
  });
}

/** Shared inputs of the source builders below. */
export interface WorkerSourceDeps {
  runtime: Pick<WorkerRuntime, "onPollIntervalChange" | "onStop">;
  config: WorkspaceConfig;
  workspaceDir: string;
  state: WorkspaceState;
  repoManager: RepoManagerLike;
  supervisor: TaskSupervisor;
  verbose?: boolean;
}

/**
 * Write one error-monitor task file, owner-only because it holds error details.
 *
 * @returns The file's path
 */
export function writeErrorMonitorTaskFile(dir: string, fileStem: string, markdown: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const taskFile = join(dir, `${fileStem}.md`);
  writeSecretFile(taskFile, markdown);
  return taskFile;
}

/**
 * Error-monitor adapters share one provider-neutral acquirer. Each source is
 * pinned to a repo (and optionally a team), so projects with different
 * credentials cannot be dispatched into the wrong codebase.
 * `[[error_monitors]]` is startup-only, so the set is built once.
 *
 * @returns The acquirers, plus what relayed Sentry events need to poll one now
 */
export async function buildErrorMonitorAcquirers(
  deps: WorkerSourceDeps,
): Promise<{ acquirers: Acquirer[]; sentryTargets: SentryPollTarget[] }> {
  const { runtime, config, workspaceDir, state, repoManager, supervisor, verbose } = deps;
  const { ErrorMonitorAcquirer, createErrorMonitorProvider } =
    await import("../acquirers/error-monitor");
  const errorTaskDir = join(workspaceDir, "error-fixes");
  const acquirers: Acquirer[] = [];
  const sentryTargets: SentryPollTarget[] = [];
  // One durable health store for every error source, so the dashboard can
  // show a source as "unreadable" instead of silently empty. Closed on
  // shutdown after the acquirers stop.
  let statusStore: AutomationStateStore | null = null;
  for (const source of polledErrorMonitors(config)) {
    const repo = findRepo(config, source.repo);
    if (!repo) throw new Error(`Error monitor "${source.id}" references unknown repo.`);
    const team = source.team ? findTeam(config, source.team) : undefined;
    const env = buildErrorMonitorEnv(source, repo, team, workspaceDir);

    const provider = createErrorMonitorProvider(source, env, workspaceDir);
    if (!statusStore) {
      const store = new AutomationStateStore(state.dbPath);
      statusStore = store;
      runtime.onStop("error-monitor status store", () => store.close());
    }
    const execute = createFleetTaskExecutor(
      { config, workspaceDir, skips: state.skips, repoManager, team, supervisor },
      {
        repo: repo.name,
        runOrigin: "error_monitor",
        errorMonitorProvider: source.provider,
        source: `error_monitor:${source.id}`,
        extraArgs: () => errorMonitorTaskArgs(config),
        // One tick can start several fixes, so each is checked too.
        holdAtOpenPrLimit: true,
      },
    );
    const acquirer = new ErrorMonitorAcquirer({
      sourceId: source.id,
      intervalSeconds: source.intervalSeconds,
      minOccurrences: source.minOccurrences,
      maxIssuesPerTick: source.maxIssuesPerTick,
      commentOnAction: source.commentOnAction,
      queue: state.queue,
      isHeld: () =>
        isRepoHeld(repo.name) ||
        (opensPr(errorMonitorTaskArgs(config)) &&
          (getOpenPrLimiter()?.holdReason(repo.name) ?? null) !== null),
      provider,
      statusStore,
      verbose,
      findOpenFixPr: createOpenFixPrLookup({
        config,
        workspaceDir,
        workerState: state.workerState,
        sourceId: source.id,
        repo: repo.name,
      }),
      executeTask: async (issue, markdown, onOutcome, regressedAt) => {
        const fileStem = errorMonitorTaskFileStem(source.id, issue.displayId, regressedAt);
        const taskFile = writeErrorMonitorTaskFile(errorTaskDir, fileStem, markdown);
        return execute(taskFile, { key: issue.externalId, labels: [], components: [] }, onOutcome);
      },
    });
    acquirers.push(acquirer);
    if (source.provider === "sentry") {
      sentryTargets.push({
        id: source.id,
        organization: source.organization,
        project: source.project,
        baseUrl: source.baseUrl,
        requestPoll: () => acquirer.requestPoll(),
      });
    }
  }
  return { acquirers, sentryTargets };
}

/**
 * Build one task poller per tracker source, wiring the actioned gate and the
 * native-blocker gate each source shares with relay task envelopes.
 *
 * Tracker identities and credentials are startup-only; the query and
 * `poll_interval` follow reloads.
 *
 * @param options.dependencyGates - Filled with each source's native-blocker
 *   gate (keyed by team name; `undefined` for a single-source workspace)
 */
export async function buildTrackerTaskAcquirers(
  deps: WorkerSourceDeps & {
    sources: FleetSourceRuntime[];
    multiTeam: boolean;
    retryQueue: Pick<ScheduledRetryStore, "activeTaskKeys">;
    pickupGate: PickupGate;
    intervalSeconds: number;
    dependencyGates: Map<string | undefined, TrackerDependencyGate>;
  },
): Promise<Acquirer[]> {
  const { runtime, config, workspaceDir, state, repoManager, supervisor, sources } = deps;
  const { TaskTrackerManager } = await import("../trackers/manager");
  // Single-source workspaces keep the tracker client lazy (automations-only
  // workspaces need no tracker credentials at startup); multi-team sources
  // carry the client built by buildTrackerSources.
  const singleTrackerManager = deps.multiTeam ? undefined : new TaskTrackerManager();
  const acquirers: Acquirer[] = [];
  for (const source of sources) {
    // Derive the actioned source key once and reuse it verbatim for the gate
    // and the subprocess env (`DEVINTERN_ACTIONED_SOURCE`), so a stale `.env`
    // tracker or a leaked team name cannot make the recorder and gate disagree.
    const actionedSource = resolveActionedSource(config, source.team);
    const getTracker = source.client
      ? () => source.client!
      : () => singleTrackerManager!.getClient();
    const actionedGate = createTaskActionedGate({
      getTracker,
      workerState: state.workerState,
      source: actionedSource,
    });
    // Share the gate with the relay task evaluator so a relayed change caused
    // by the worker's own post-PR transition is not re-implemented either.
    source.isTaskActionedUnchanged = actionedGate;
    source.getTracker = getTracker;
    source.heldTaskKeys = () => deps.retryQueue.activeTaskKeys(source.team?.name);
    const dependencyDeps = trackerDependencyDeps({
      config,
      workspaceDir,
      state,
      tracker: source.tracker,
      teamName: source.team?.name,
      getTracker,
    });
    source.dependencyGate = dependencyDeps.dependencyGate;
    if (dependencyDeps.dependencyGate) {
      deps.dependencyGates.set(source.team?.name, dependencyDeps.dependencyGate);
    }
    const taskAcquirer = createWorkspaceTaskAcquirer({
      config,
      workspaceDir,
      workerState: state.workerState,
      queue: state.queue,
      skips: state.skips,
      repoManager,
      detector: source.detector,
      searchTasks: source.searchTasks,
      isTaskActionedUnchanged: (taskKey, updated) => actionedGate(taskKey, updated),
      // A ticket the dashboard retry drain owns is never started by the poller:
      // the retry's own transition bumps the stamp mid-run, and the actioned
      // marker only lands as that run finishes.
      heldTaskKeys: () => deps.retryQueue.activeTaskKeys(source.team?.name),
      actionedSource,
      query: source.query,
      intervalSeconds: deps.intervalSeconds,
      gate: deps.pickupGate,
      team: source.team,
      verbose: deps.verbose,
      supervisor,
      ...dependencyDeps,
    });
    runtime.onPollIntervalChange((seconds) => taskAcquirer.updateInterval(seconds));
    acquirers.push(taskAcquirer);
  }
  return acquirers;
}
