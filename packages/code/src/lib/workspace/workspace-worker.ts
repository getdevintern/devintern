/**
 * Worker workspace (fleet) mode: the composition root.
 *
 * One `devintern worker` process drives every repo in the workspace: a
 * single fleet task acquirer polls the tracker with the workspace query,
 * routes each ready task to its repo (never guessing), and executes it in a
 * disposable worktree with a per-repo environment. All durable state lives
 * in the central workspace DB.
 *
 * Startup runs in a fixed order: environment and preflight checks, the
 * shared queues, startup recovery (`worker-startup-recovery.ts`), periodic
 * maintenance (`worker-maintenance.ts`), the task sources
 * (`worker-sources.ts`, `worker-scheduled-acquirers.ts`, fleet events), live
 * reload (`worker-reload.ts`), the dashboard, and finally the worker loop.
 * Every component subscribes to reloads and shutdown through one
 * {@link WorkerRuntime} registry.
 */

import { dirname, resolve } from "path";

import type { Acquirer } from "../../worker";
import { startAdvisor } from "../advisor/scheduler";
import { startNotificationMaintenance } from "../notifications/maintenance";
import { TaskThreadReporter } from "../notifications/task-thread-delivery";
import { stripTaskThreadEnv } from "../notifications/task-thread-target";
import { InjectedTaskStore } from "../state/injected-tasks";
import { ScheduledRetryStore } from "../state/run-retry";
import { composeScheduledJobActions } from "../automation/scheduled-jobs";
import type { DashboardAutomationActions } from "../automation/acquirer";
import type { DashboardFeedbackDispatcher } from "../review/dashboard-feedback";
import { flushAnalytics, trackWorkerStarted } from "../observability/analytics";
import { createTaskSupervisor } from "../worker/supervisor";
import type { TaskSupervisor } from "../worker/supervisor";
import { dailyCapSupervisorOptions } from "../worker/daily-cap";
import { hostDiskSupervisorOptions } from "../worker/host-disk";
import { hostMemorySupervisorOptions } from "../worker/host-memory";
import { startJobCgroups } from "../worker/job-cgroup";
import type { PickupGate } from "../worker/schedule";
import { OpenPrLimiter, setOpenPrLimiter } from "../worker/open-pr-limit";
import { gateSupervisor } from "../worker/repo-access";
import { createWorkerRestartHandoff } from "../worker/restart-handoff";
import { startWorkerRestartWatcher } from "../worker/restart-watcher";
import type { WorkerRestartWatcher } from "../worker/restart-watcher";
import { startWorkerControlWatcher } from "../worker/control-watcher";
import type { WorkerControlWatcher } from "../worker/control-watcher";
import { sweepDeadRuns } from "../worker/dead-run";
import { getWorkerFailover } from "../worker/failover";
import { cleanUpClosedPrs } from "./closed-pr-cleanup";
import { loadWorkerWorkspaceConfig } from "./config";
import type { WorkspaceConfig } from "./config";
import { assertWorkspaceHasWork } from "./startup-work";
import { isAutomationsOnly } from "./worker-mode";
import { startJiraWebhookRefresher } from "../relay/jira-webhook-refresh";
import { buildTrackerSources } from "./tracker-sources";
import {
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceDbPath,
  writeWorkerStartMarker,
} from "./paths";
import { createWorkspaceLock, openWorkspaceState } from "./state";
import type { WorkspaceState } from "./state";
import { RepoManager } from "./repo-manager";
import { warnOnCiPermissionIssues } from "./ci-permission-check";
import { buildRetryQueueAcquirer } from "./retry-queue-builder";
import { buildStackedPrAcquirer, createStackedBaseChecker } from "./stacked-pr-acquirer";
import { createInjectedStartupRecovery } from "./injected-recovery";
import { createIdleWorkerAutoUpdater } from "./worker-auto-update";
import { PlanSupervisor } from "../plans/plan-supervisor";
import { createAccessEvents } from "../notifications/access-events";
import { hostTimeZone } from "../state/run-activity";
import type { AccessCheckResult } from "../worker/startup";
import { setPlanSupervisor } from "../plans/plan-supervisor-registry";
import type { TrackerDependencyGate } from "./tracker-dependency-gate";
import { buildFleetEvents } from "./fleet-event-acquirers";
import { assertTeamPrSyncSandbox } from "./team-pr-sync";
import { startRepoAccess } from "./repo-access-setup";
import { createWorkerRuntime } from "./worker-runtime";
import type { WorkerRuntime } from "./worker-runtime";
import { startWorkerDashboard } from "./worker-dashboard";
import { resolveFleetAutomations, startWorkerConfigReloader } from "./worker-reload";
import { DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT } from "../worker/harness-quota";
import {
  migrateWorkspaceTrackerSettings,
  recoverOrphanedWorkspaceRuns,
} from "./worker-startup-recovery";
import {
  ensureAgentWritableWorkspaceDirs,
  pruneInjectedTasks,
  startInjectedTaskSweeper,
  startReviewWorktreeSweeper,
  startWorktreeSweeper,
  sweepAllWorktrees,
  sweepIdleReviewWorktrees,
} from "./worker-maintenance";
import {
  applyWorkspaceEnv,
  assertWorkerHasRepos,
  logAgentConcurrency,
  startLoggedWorkerFailover,
  startWorkspacePickupGate,
  warnOnPushAuthIssues,
} from "./worker-startup";
import {
  buildErrorMonitorAcquirers,
  buildInjectedTaskAcquirer,
  buildTrackerTaskAcquirers,
} from "./worker-sources";
import type { InjectedTaskAcquirer } from "./injected-acquirer";
import { buildScheduledAcquirers } from "./worker-scheduled-acquirers";
import { createOpenPrRules } from "./open-pr-target";

export interface RunWorkspaceWorkerOptions {
  /** Explicit workspace.toml path (defaults to the workspace home). */
  workspacePath?: string;
  verbose?: boolean;
  /** CLI release attached to anonymous worker startup analytics. */
  cliVersion?: string;
  /** Activate an eligible Worker Pilot after validation, before sources acquire work. */
  beforeAcquirersStart?: () => Promise<void>;
  /** Revalidate paid or trial automation access while the daemon remains alive. */
  accessCheck?: () => Promise<AccessCheckResult>;
  /** The license result the daemon started with (the Pilot activation's, if one ran). */
  startupAccess?: () => AccessCheckResult;
}

/** Shared durable queues the dashboard and `worker add` write into. */
interface WorkerQueues {
  /** Dashboard retries: drained by this worker's retry-queue acquirer. */
  retryQueue: ScheduledRetryStore;
  /** Ad-hoc `devintern worker add` tasks, drained through the fleet executor. */
  injectedTasks: InjectedTaskStore;
}

/** Open the shared queues and start the injected-task retention sweep. */
function openWorkerQueues(runtime: WorkerRuntime, workspaceDir: string): WorkerQueues {
  const retryQueue = new ScheduledRetryStore(workspaceDbPath(workspaceDir));
  runtime.onStop("retry queue", () => retryQueue.close());
  const injectedTasks = new InjectedTaskStore(workspaceDbPath(workspaceDir));
  runtime.onStop("injected task store", () => injectedTasks.close());
  ensureAgentWritableWorkspaceDirs(workspaceDir);
  pruneInjectedTasks(injectedTasks);
  const sweeper = startInjectedTaskSweeper(injectedTasks);
  runtime.onStop("injected task sweeper", () => clearInterval(sweeper));
  return { retryQueue, injectedTasks };
}

/** Admission supervisor whose concurrency limits follow reloads. */
function createWorkerSupervisor(
  runtime: WorkerRuntime,
  config: WorkspaceConfig,
  dbPath: string,
): TaskSupervisor {
  const supervisor = createTaskSupervisor(config.workspace.execution, {
    ...hostMemorySupervisorOptions(),
    ...hostDiskSupervisorOptions(),
    ...dailyCapSupervisorOptions(dbPath, () => config.workspace.execution),
  });
  runtime.onConfigApplied((updated) =>
    supervisor.updateLimits({
      maxConcurrency: updated.workspace.execution.maxConcurrency,
      maxConcurrencyPerRepo: updated.workspace.execution.maxConcurrencyPerRepo,
    }),
  );
  return supervisor;
}

/** `max_open_prs` accounting; a raised limit is noticed on the reload itself. */
function createOpenPrLimiter(
  runtime: WorkerRuntime,
  config: WorkspaceConfig,
  workspaceDir: string,
  workerState: WorkspaceState["workerState"],
): OpenPrLimiter {
  const limiter = new OpenPrLimiter({
    ruleFor: createOpenPrRules(config, workspaceDir),
    workerState,
  });
  setOpenPrLimiter(limiter);
  runtime.onConfigApplied(() => limiter.refresh());
  runtime.onStop("open pull request limit", () => {
    limiter.stop();
    setOpenPrLimiter(null);
  });
  return limiter;
}

/**
 * Sweep stale worktrees now and keep sweeping while the worker runs: a
 * long-lived worker would otherwise accumulate worktrees that age past the
 * TTL until the next restart.
 */
async function startWorktreeMaintenance(
  runtime: WorkerRuntime,
  config: WorkspaceConfig,
  repoManager: RepoManager,
): Promise<void> {
  await sweepAllWorktrees(config.repos, repoManager, config.workspace.worktreesTtlDays);
  const sweeper = startWorktreeSweeper(
    () => config.repos,
    repoManager,
    () => config.workspace.worktreesTtlDays,
  );
  runtime.onStop("worktree sweeper", () => clearInterval(sweeper));

  const perRepoLimit = () => config.workspace.execution.maxConcurrencyPerRepo;
  await sweepIdleReviewWorktrees(perRepoLimit());
  const reviewSweeper = startReviewWorktreeSweeper(perRepoLimit);
  runtime.onStop("review worktree sweeper", () => clearInterval(reviewSweeper));
}

/** Inputs of {@link buildWorkerAcquirers}. */
interface WorkerAcquirerDeps extends WorkerQueues {
  runtime: WorkerRuntime;
  config: WorkspaceConfig;
  workspaceDir: string;
  state: WorkspaceState;
  repoManager: RepoManager;
  supervisor: TaskSupervisor;
  pickupGate: PickupGate;
  multiTeam: boolean;
  initialQuery: string | undefined;
  intervalSeconds: number;
  verbose?: boolean;
}

/**
 * Build every acquirer, in start order: dashboard retries first (short
 * interval, ahead of the slower pollers), `worker add` and stacked PRs,
 * schedules, error monitors, tracker pollers, then PR and relay events.
 */
async function buildWorkerAcquirers(deps: WorkerAcquirerDeps): Promise<{
  acquirers: Acquirer[];
  automationActions: DashboardAutomationActions;
  /** Sends PR feedback typed in the dashboard to the worker; absent without GitHub PR handling. */
  dispatchPrFeedback?: DashboardFeedbackDispatcher;
  sourceCount: number;
  injectedAcquirer: InjectedTaskAcquirer;
}> {
  const { runtime, config, workspaceDir, state, repoManager, supervisor, verbose } = deps;
  const executorDeps = { config, workspaceDir, skips: state.skips, repoManager, supervisor };
  // Native-blocker gate per polled source, filled as the sources are built.
  const dependencyGates = new Map<string | undefined, TrackerDependencyGate>();
  const injectedAcquirer = buildInjectedTaskAcquirer(
    executorDeps,
    deps.injectedTasks,
    verbose,
    state.workerState,
  );
  const acquirers: Acquirer[] = [
    buildRetryQueueAcquirer(executorDeps, deps.retryQueue, verbose, (team) =>
      dependencyGates.get(team),
    ),
    injectedAcquirer,
    // Keep stacked PRs on their base: restack, retarget after a merge.
    ...(await buildStackedPrAcquirer({
      config,
      workspaceDir,
      store: deps.injectedTasks,
      repoManager,
    })),
  ];
  const scheduled = buildScheduledAcquirers({
    runtime,
    config,
    workspaceDir,
    dbPath: state.dbPath,
    repoManager,
    supervisor,
  });
  acquirers.push(scheduled.automations, scheduled.estimations);

  const sourceDeps = { runtime, config, workspaceDir, state, repoManager, supervisor, verbose };
  const errorMonitors = await buildErrorMonitorAcquirers(sourceDeps);
  acquirers.push(...errorMonitors.acquirers);

  // Tracker identities and credentials are startup-only; none in automations-only mode.
  const sources = await buildTrackerSources({
    config,
    workspaceDir,
    initialQuery: deps.initialQuery,
    pollIntervalMs: () => runtime.pollIntervalSeconds() * 1000,
  });
  acquirers.push(
    ...(await buildTrackerTaskAcquirers({
      ...sourceDeps,
      sources,
      multiTeam: deps.multiTeam,
      retryQueue: deps.retryQueue,
      pickupGate: deps.pickupGate,
      intervalSeconds: deps.intervalSeconds,
      dependencyGates,
    })),
  );

  const fleetEvents = await buildFleetEvents({
    config,
    workspaceDir,
    state,
    repoManager,
    sources,
    intervalSeconds: deps.intervalSeconds,
    verbose,
    runtime,
    supervisor,
    isStackedBase: createStackedBaseChecker(config, deps.injectedTasks),
    sentryTargets: errorMonitors.sentryTargets,
  });
  acquirers.push(...fleetEvents.acquirers);

  // Dashboard Automations page: prompt automations, estimation sweeps, and the
  // scheduled conflict window, each with an on-demand "Run now".
  const automationActions = composeScheduledJobActions({
    automations: scheduled.automations,
    estimations: scheduled.estimations,
    conflicts: () => fleetEvents.controls,
    conflictAgent: () => config.workspace.conflictAgent,
    autoMerge: () => fleetEvents.controls,
    autoMergeSettings: () => config.workspace.autoMerge,
  });
  return {
    acquirers,
    automationActions,
    ...(fleetEvents.controls
      ? { dispatchPrFeedback: fleetEvents.controls.dispatchDashboardFeedback }
      : {}),
    sourceCount: sources.length,
    injectedAcquirer,
  };
}

/**
 * Start the orchestrator plan supervisor. Lock-gated like notification
 * delivery: only the worker that holds the workspace lock supervises plans.
 * `[orchestrator]` is read live, so reloads apply to the next pass.
 */
function startPlanSupervisor(
  runtime: WorkerRuntime,
  config: WorkspaceConfig,
  workspaceDir: string,
): void {
  const supervisor = new PlanSupervisor({ workspaceDir, settings: () => config.orchestrator });
  setPlanSupervisor(supervisor);
  supervisor.start();
  runtime.onStop("plan supervisor", () => {
    supervisor.stop();
    setPlanSupervisor(null);
  });
}

/** Keep Jira dynamic webhooks alive: a check at startup, then daily. */
function startJiraWebhookRefresh(runtime: WorkerRuntime, workspaceDir: string): void {
  runtime.onStop("jira webhook refresh", startJiraWebhookRefresher(workspaceDir));
}

/** Startup banner: workspace, agent concurrency, and live reload. */
function logWorkerBanner(config: WorkspaceConfig, configPath: string, multiTeam: boolean): void {
  const teamsLabel = multiTeam ? `, ${config.teams.length} team(s)` : "";
  console.log(`🗂️  Workspace: ${configPath} (${config.repos.length} repo(s)${teamsLabel})`);
  logAgentConcurrency(config);
  console.log(
    "🔄 Live config reload armed: edits to workspace.toml apply automatically (SIGHUP forces one)",
  );
}

/** Open the thread-result reporter and release its connection on worker stop. */
function createTaskThreadReporter(
  runtime: WorkerRuntime,
  workspaceDir: string,
  dbPath: string,
): TaskThreadReporter {
  const reporter = new TaskThreadReporter({ workspaceDir, dbPath });
  runtime.onStop("task thread reports", () => reporter.close());
  return reporter;
}

/** Control-file watcher (cancels, harness limits) plus the periodic dead-run sweep. */
function createFleetControlWatcher(deps: {
  workspaceDir: string;
  state: WorkspaceState;
  store: InjectedTaskStore;
  injectedAcquirer: InjectedTaskAcquirer;
  supervisor: TaskSupervisor;
}): WorkerControlWatcher {
  const { workspaceDir, state, store, injectedAcquirer, supervisor } = deps;
  let lastSweep = 0;
  const suspects = new Set<number>();
  return startWorkerControlWatcher({
    workspaceDir,
    handler: {
      dbPath: store.path,
      store,
      requestCancel: (taskKey, options) => injectedAcquirer.requestCancel(taskKey, options),
      failover: () => getWorkerFailover(),
      clearPersistedLimit: (harness) => {
        state.queue.clearRateLimit(harness);
        state.queue.setQuotaSnapshot(harness, null);
      },
      persistLimit: (harness, untilMs) => {
        state.queue.setRateLimit(harness, untilMs);
        state.queue.setQuotaSnapshot(harness, null);
      },
    },
    isShuttingDown: () => supervisor.isDraining(),
    onTick: () => {
      const now = Date.now();
      if (now - lastSweep < 10_000) return;
      lastSweep = now;
      try {
        sweepDeadRuns({ dbPath: state.dbPath, workspaceDir, suspects });
      } catch (error) {
        console.warn(`⚠️  [fleet] dead-run sweep failed: ${(error as Error).message}`);
      }
    },
  });
}

/**
 * Assemble and start the worker in workspace (fleet) mode.
 *
 * Loads the workspace config and shared `.env` (applied to this process so
 * the tracker client can be constructed), recovers what a previous worker
 * left behind, sweeps stale worktrees, and runs every acquirer under the
 * workspace-wide lock.
 *
 * The caller has already passed the license gate.
 */
export async function runWorkspaceWorker(options: RunWorkspaceWorkerOptions): Promise<void> {
  stripTaskThreadEnv(process.env); // inherited T3 Code thread context stays out
  const configPath = options.workspacePath
    ? resolve(options.workspacePath)
    : workspaceConfigPath(resolveWorkspaceDir());
  const workspaceDir = options.workspacePath ? dirname(configPath) : resolveWorkspaceDir();
  writeWorkerStartMarker(workspaceDir);
  const config = loadWorkerWorkspaceConfig(configPath);
  assertWorkerHasRepos(config, configPath);
  const runtime = createWorkerRuntime(config);

  const { multiTeam, initialQuery, intervalSeconds } = applyWorkspaceEnv(config, workspaceDir);
  startJobCgroups(config.workspace.execution); // before any job spawns
  const automationProblems = resolveFleetAutomations(config).problems;
  if (automationProblems.length > 0) {
    throw new Error(`Invalid ${configPath}:\n- ${automationProblems.join("\n- ")}`);
  }
  // Fail before lock/state; buildFleetEvents re-checks for direct callers.
  assertTeamPrSyncSandbox(config, workspaceDir);

  const queues = openWorkerQueues(runtime, workspaceDir);
  assertWorkspaceHasWork(config, queues.retryQueue, queues.injectedTasks, multiTeam, initialQuery);
  if (isAutomationsOnly(config)) {
    console.log("🤖 [fleet] automations-only mode: no tracker, error-monitor, relay, or PR work");
  }

  const state = openWorkspaceState(workspaceDir);
  const taskThreadReporter = createTaskThreadReporter(runtime, workspaceDir, state.dbPath);
  // Prune + sweeper now; delivery starts in onStarted (lock held), so a worker
  // that loses the lock race never double-sends.
  const notificationDelivery = startNotificationMaintenance(state.dbPath, () => config);
  runtime.onStop("notification delivery", () => notificationDelivery.stop());
  await startLoggedWorkerFailover(
    state.queue,
    () => config.defaults.harnessQuotaReservePercent ?? DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
  );
  const repoManager = new RepoManager(workspaceDir);
  const observeAccess = createAccessEvents({
    dbPath: state.dbPath,
    meta: state.workerState,
    timeZone: () => config.notifications?.timezone ?? hostTimeZone(),
  });
  const supervisor = gateSupervisor(createWorkerSupervisor(runtime, config, state.dbPath));
  const openPrLimiter = createOpenPrLimiter(runtime, config, workspaceDir, state.workerState);
  // Before anything polls, so held repositories are never picked up.
  await startRepoAccess({ runtime, config, workspaceDir, dbPath: state.dbPath });

  // Startup recovery finishes before any acquirer is constructed or polls.
  migrateWorkspaceTrackerSettings(config, workspaceDir);
  const orphanRecovery = await recoverOrphanedWorkspaceRuns({
    config,
    workspaceDir,
    dbPath: state.dbPath,
  });
  cleanUpClosedPrs(state.workerState);
  const injectedStartup = createInjectedStartupRecovery(
    queues.injectedTasks,
    workspaceDir,
    options.beforeAcquirersStart,
    orphanRecovery.deferredRunIds,
  );
  runtime.onStop("injected startup recovery", () => injectedStartup.close());

  const pickupGate = startWorkspacePickupGate(config, workspaceDir);
  await startWorktreeMaintenance(runtime, config, repoManager);
  if (!isAutomationsOnly(config)) {
    await warnOnPushAuthIssues(config, workspaceDir, repoManager);
    // Runs in the background: CI-read permission problems are warnings only.
    void warnOnCiPermissionIssues(config, workspaceDir);
  }

  const { acquirers, automationActions, dispatchPrFeedback, sourceCount, injectedAcquirer } =
    await buildWorkerAcquirers({
      ...queues,
      runtime,
      config,
      workspaceDir,
      state,
      repoManager,
      supervisor,
      pickupGate,
      multiTeam,
      initialQuery,
      intervalSeconds,
      verbose: options.verbose,
    });
  // Idle self-update: while the daemon runs for weeks, keep a global
  // npm/bun install current — checked at most daily, applied only when the
  // supervisor is idle, never touching source/local installs. Opt out with
  // [worker] auto_update = false (live-reloaded) or DEVINTERN_NO_UPDATE=1.
  const restartHandoff = createWorkerRestartHandoff({
    supervisor,
    requestShutdown: () => process.kill(process.pid, "SIGTERM"),
  });
  const reloader = startWorkerConfigReloader({
    runtime,
    config,
    configPath,
    workspaceDir,
    multiTeam,
    sourceCount,
    isRestartPending: () => restartHandoff.isRestartPending(),
  });
  const dashboard = await startWorkerDashboard({
    runtime,
    config,
    automationActions,
    dispatchPrFeedback,
    pickupGate,
    supervisor,
  });
  logWorkerBanner(config, configPath, multiTeam);

  const autoUpdater = createIdleWorkerAutoUpdater({
    config,
    supervisor,
    cliVersion: options.cliVersion ?? "0.0.0",
    handoff: restartHandoff,
  });
  autoUpdater.start();
  runtime.onStop("auto-updater", () => autoUpdater.stop());
  // `worker restart --when-idle` asks this same handoff to hold admissions and
  // hand over to the current binary without touching running jobs.
  let restartWatcher: WorkerRestartWatcher | null = null;
  runtime.onStop("restart watcher", () => {
    restartWatcher?.stop();
    restartWatcher = null;
  });
  let controlWatcher: WorkerControlWatcher | null = null;
  runtime.onStop("control watcher", () => {
    controlWatcher?.stop();
    controlWatcher = null;
  });

  const analyticsTracker = multiTeam
    ? [...new Set(config.teams.map((team) => team.tracker))].sort().join(",")
    : config.defaults.tracker;
  const { startWorker } = await import("../../worker");
  await startWorker(
    {
      lock: createWorkspaceLock(workspaceDir),
      label: workspaceDir,
      // Capture logs in the workspace home: one daemon serves many repos, and
      // the dashboard's log tailer already searches this directory.
      logDir: workspaceDir,
      beforeAcquirersStart: injectedStartup.hook,
      accessCheck: options.accessCheck,
      onAccessResult: observeAccess,
      // Retries stop before the drain so one cannot take the successor's port.
      beginShutdown: () => (dashboard.suspendRetries(), supervisor.drain()),
      // Every stop hook runs once, in reverse registration order, before
      // finalExitCode (so the dashboard socket is already released).
      onShutdown: () => runtime.stop(),
      finalExitCode: () => restartHandoff.finalExitCode(),
      // Lock-gated work: a worker that loses the lock race never gets here.
      onStarted: async (acquirerNames) => {
        reloader.markLockHeld();
        openPrLimiter.start();
        notificationDelivery.start();
        // The first recheck is an hour away: a Pilot may already be near its end.
        observeAccess(options.startupAccess?.());
        taskThreadReporter.start();
        startPlanSupervisor(runtime, config, workspaceDir);
        runtime.onStop("advisor", startAdvisor({ workspaceDir, dbPath: state.dbPath }));
        if (!isAutomationsOnly(config)) startJiraWebhookRefresh(runtime, workspaceDir);
        // Re-read the file now that the lock is held: records which version
        // is live (or why the on-disk version was rejected) for the dashboard.
        reloader.reload("worker started");
        trackWorkerStarted({
          cliVersion: options.cliVersion ?? "0.0.0",
          tracker: analyticsTracker,
          acquirerNames,
          configDir: workspaceDir,
        });
        await flushAnalytics();
      },
    },
    acquirers,
  );

  // Start only after startWorker registered its SIGINT/SIGTERM handlers: a
  // request already on disk would otherwise restart the process during
  // onStarted's awaits, before the handover path owns those signals.
  restartWatcher = startWorkerRestartWatcher({
    workspaceDir,
    handoff: restartHandoff,
    isShuttingDown: () => supervisor.isDraining(),
  });
  restartWatcher.start();

  controlWatcher = createFleetControlWatcher({
    workspaceDir,
    state,
    store: queues.injectedTasks,
    injectedAcquirer,
    supervisor,
  });
  controlWatcher.start();
}
