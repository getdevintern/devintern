/**
 * Live reload of `workspace.toml` for the fleet worker: the gate that rejects
 * startup-only edits, and the reloader wiring that hands every accepted
 * reload to the worker runtime's listeners.
 */

import type { AutomationConfig } from "../automation/config";
import { warnUninstalledHarnessPins } from "../agent/selection";
import { harnessPinnedJobs, loadWorkerWorkspaceConfig } from "./config";
import type { WorkspaceConfig } from "./config";
import { appliedConfigRecorder, WorkspaceConfigReloader } from "./config-reload";
import type { ReloadOutcome } from "./config-reload";
import { teamPrSyncSandboxError } from "./team-pr-sync";
import { createConfigRestartScheduler } from "./worker-config-restart";
import { isAutomationsOnly } from "./worker-mode";
import type { WorkerRuntime } from "./worker-runtime";

/**
 * Enabled-and-shape-valid automations for the current fleet, plus any
 * semantic problems. Shared by worker startup (problems are fatal) and the
 * live-reload path (problems surface as errors; offending entries do not
 * schedule, so a repo-less automation can never run outside every repo).
 */
export function resolveFleetAutomations(config: WorkspaceConfig): {
  automations: AutomationConfig[];
  problems: string[];
} {
  const problems: string[] = [];
  const fleetAutomations: AutomationConfig[] = [];
  for (const automation of config.automations) {
    if (!automation.repo && config.repos.length !== 1) {
      problems.push(
        `Automation "${automation.id}" must set repo when the workspace has multiple repositories.`,
      );
      continue;
    }
    fleetAutomations.push(automation);
  }
  return { automations: fleetAutomations, problems };
}

/** Runtime facts the production reload validator needs about the worker. */
export interface ReloadValidationContext {
  /** Multi-team mode builds per-team clients, so team identities restart. */
  multiTeam: boolean;
  /** Running change-detector sources; 0 means none could be initialized. */
  sourceCount: number;
  /**
   * Workspace home, for resolving each repo's effective env (the
   * `sync_team_prs` sandbox gate). Defaults to the resolved workspace dir.
   */
  workspaceDir?: string;
}

function teamRuntimeShape(value: WorkspaceConfig) {
  return value.teams.map(({ name, tracker, envFile, env }) => ({ name, tracker, envFile, env }));
}

/** One startup-only setting: a reload that changes its snapshot is rejected. */
export interface StartupOnlySetting {
  /** Section or key name, as written in `workspace.toml`. */
  section: string;
  /** The value the running worker was built from (compared as JSON). */
  snapshot: (config: WorkspaceConfig) => unknown;
  /** Rejection message shown when a reload changes the snapshot. */
  message: string;
}

/**
 * Settings the worker reads once at startup. Components built from them
 * (tracker clients, team identities, error-monitor pollers, the dashboard
 * server, the pickup gate) are not rebuilt on reload, so a change needs a
 * restart. Checked in order; the first change found is reported.
 */
export const STARTUP_ONLY_SETTINGS: readonly StartupOnlySetting[] = [
  {
    section: "[workspace].mode",
    snapshot: isAutomationsOnly,
    message: "[workspace].mode is startup-only; restart the worker to change it.",
  },
  {
    section: "[defaults].tracker",
    snapshot: (config) => config.defaults.tracker,
    message: "[defaults].tracker is startup-only; restart the worker to change it.",
  },
  {
    section: "[[teams]]",
    snapshot: teamRuntimeShape,
    message:
      "Team names, trackers, env_file, and inline env are startup-only; restart the worker to change them.",
  },
  {
    section: "[[error_monitors]]",
    snapshot: (config) => config.errorMonitors,
    message: "[[error_monitors]] is startup-only; restart the worker to change it.",
  },
  {
    section: "[workspace].dashboard",
    snapshot: (config) => [config.workspace.dashboard, config.workspace.dashboardPort],
    message:
      "[workspace].dashboard and dashboard_port are startup-only; restart the worker to change them.",
  },
  {
    // `[dashboard.access]` is read per request and applies live.
    section: "[dashboard]",
    snapshot: ({ dashboard }) => [dashboard.allowedOrigins, dashboard.tailscaleAutodetect],
    message:
      "[dashboard] allowed_origins and tailscale_autodetect are startup-only; restart the worker to change them ([dashboard.access] applies live).",
  },
  {
    section: "[worker.schedule]",
    snapshot: (config) => config.worker.schedule,
    message: "[worker.schedule] is startup-only; restart the worker to change it.",
  },
];

/** What a reload from `current` to `next` would run into. */
export interface ReloadProblems {
  /** Problems that make the worker reject the reload. */
  errors: string[];
  /** Startup-only settings the reload changes; the worker refuses them live. */
  restartRequired: string[];
}

/**
 * Every check a live reload applies, collected rather than thrown, so a
 * proposed config can be judged by the same rules before it is written
 * (`proposals/validate-config.ts`). Startup-only changes are listed apart:
 * the file is valid, the running worker just needs a restart to use it.
 */
export function workspaceReloadProblems(
  next: WorkspaceConfig,
  current: WorkspaceConfig,
  context: ReloadValidationContext,
): ReloadProblems {
  const errors = [...resolveFleetAutomations(next).problems];
  const restartRequired = STARTUP_ONLY_SETTINGS.filter(
    (setting) =>
      JSON.stringify(setting.snapshot(next)) !== JSON.stringify(setting.snapshot(current)),
  ).map((setting) => setting.message);
  const pollsTracker = !context.multiTeam && !isAutomationsOnly(next);
  if (pollsTracker && next.defaults.taskQuery && context.sourceCount === 0) {
    errors.push(
      `task_query cannot be enabled live because the ${current.defaults.tracker} change detector ` +
        "could not be initialized; fix its required workspace .env settings and restart the worker.",
    );
  }
  // A reload enabling `sync_team_prs` (or dropping a repo's sandbox) must
  // meet the same bar as startup.
  const sandbox = teamPrSyncSandboxError(next, context.workspaceDir);
  if (sandbox !== null) errors.push(sandbox);
  return { errors, restartRequired };
}

/**
 * The production reload gate the workspace worker installs on its reloader:
 * rejects runtime-incompatible edits before the shared config instance is
 * mutated (see `applyWorkspaceConfig`). Edits it allow apply live — including
 * the whole `[worker]` section (e.g. `auto_update`); the settings in
 * {@link STARTUP_ONLY_SETTINGS} need a restart. A reload whose only problem is
 * a startup-only change schedules a when-idle restart from
 * {@link startWorkerConfigReloader} when `[worker] restart_on_config_change`
 * is enabled.
 */
export function validateReloadedWorkspaceConfig(
  next: WorkspaceConfig,
  current: WorkspaceConfig,
  context: ReloadValidationContext,
): void {
  const fleet = resolveFleetAutomations(next);
  if (fleet.problems.length > 0) throw new Error(fleet.problems.join("\n- "));
  warnUninstalledHarnessPins(harnessPinnedJobs(next));
  const { errors, restartRequired } = workspaceReloadProblems(next, current, context);
  // A startup-only change is reported first, as before.
  const first = restartRequired[0] ?? errors[0];
  if (first !== undefined) throw new Error(first);
}

/** Running worker reloader; the applied-config record waits for the worker lock. */
export interface WorkerConfigReloader {
  /** Re-read the file now (e.g. once the worker lock is held). */
  reload(reason: string): ReloadOutcome;
  /** Start writing the applied-config record (call only while holding the worker lock). */
  markLockHeld(): void;
}

/**
 * Watch `workspace.toml` and apply accepted edits through the worker runtime.
 *
 * Live reload keeps queries, fixed team destinations, routing, repos,
 * automations, worker_task_args, concurrency, and cadence live. Team
 * identities and credentials require rebuilding clients/detectors and
 * therefore restart. The applied-config record is written only once this
 * process holds the worker lock ({@link WorkerConfigReloader.markLockHeld}),
 * so a second worker that loses the lock race never overwrites the running
 * worker's record.
 */
export function startWorkerConfigReloader(options: {
  runtime: WorkerRuntime;
  config: WorkspaceConfig;
  configPath: string;
  workspaceDir: string;
  multiTeam: boolean;
  /** Running change-detector sources (see {@link ReloadValidationContext}). */
  sourceCount: number;
  /** Injectable logger, clock, and handoff check (tests). */
  log?: (message: string) => void;
  warn?: (message: string) => void;
  now?: () => number;
  pid?: number;
  restartTimeoutMs?: number;
  isRestartPending?: () => boolean;
}): WorkerConfigReloader {
  const { runtime, config, configPath, workspaceDir, multiTeam, sourceCount } = options;
  const context: ReloadValidationContext = { multiTeam, sourceCount, workspaceDir };
  const restartScheduler = createConfigRestartScheduler({
    workspaceDir,
    ...(options.pid !== undefined ? { pid: options.pid } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.restartTimeoutMs !== undefined ? { timeoutMs: options.restartTimeoutMs } : {}),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.warn !== undefined ? { warn: options.warn } : {}),
    ...(options.isRestartPending !== undefined
      ? { isRestartPending: options.isRestartPending }
      : {}),
  });
  let holdsWorkerLock = false;
  let restartOnlyReload = false;
  const recordReloadOutcome = appliedConfigRecorder(workspaceDir, configPath);
  const reloader = new WorkspaceConfigReloader({
    configPath,
    current: config,
    load: loadWorkerWorkspaceConfig,
    validate: (next, active) => {
      restartOnlyReload = false;
      const problems = workspaceReloadProblems(next, active, context);
      if (problems.errors.length === 0 && problems.restartRequired.length > 0) {
        restartOnlyReload = true;
        if (next.worker.restartOnConfigChange) {
          const changed = new Set(problems.restartRequired);
          const sections = STARTUP_ONLY_SETTINGS.filter((setting) =>
            changed.has(setting.message),
          ).map((setting) => setting.section);
          restartScheduler.schedule(sections);
        } else {
          restartScheduler.cancelIfQueued();
        }
      }
      validateReloadedWorkspaceConfig(next, active, context);
    },
    onApplied: (updated) => runtime.applyConfig(updated),
    onOutcome: (outcome) => {
      const restartOnly = restartOnlyReload;
      restartOnlyReload = false;
      if (holdsWorkerLock) recordReloadOutcome(outcome);
      if (!restartOnly) restartScheduler.cancelIfQueued();
    },
  });
  reloader.start();
  runtime.onStop("config reloader", () => reloader.stop());
  return {
    reload: (reason) => reloader.reload(reason),
    markLockHeld: () => {
      holdsWorkerLock = true;
    },
  };
}
