/**
 * Scheduled acquirers of the fleet worker: `[[automations]]` and
 * `[[estimations]]`. Both are always assembled (even with no entries yet) so a
 * live reload can add schedules without a restart; each run holds a
 * supervisor slot like any other agent job.
 */

import { randomUUID } from "crypto";

import { AutomationAcquirer } from "../automation/acquirer";
import type { AutomationRunContext, AutomationTrigger } from "../automation/acquirer";
import { automationTaskArgs } from "../automation/config";
import { EstimationAcquirer } from "../automation/estimation-acquirer";
import type { AutomationConfig } from "../automation/config";
import { resolveTrial } from "../automation/trial";
import { getOpenPrLimiter } from "../worker/open-pr-limit";
import { isRepoHeld } from "../worker/repo-access";
import { JobNotStartedError } from "../worker/supervisor";
import type { TaskSupervisor } from "../worker/supervisor";
import { findRepo } from "./config";
import type { WorkspaceConfig } from "./config";
import { fleetTaskArgs } from "./fleet-executor";
import type { RepoManagerLike } from "./fleet-executor";
import {
  resolveWorkspaceAutomationContext,
  resolveWorkspaceEstimationContext,
} from "./schedule-context";
import { automationHarnessBlockedUntil, estimationHarnessBlockedUntil } from "./repo-harness";
import { scheduledEstimations } from "./worker-mode";
import { resolveFleetAutomations } from "./worker-reload";
import type { WorkerReloadRegistry } from "./worker-runtime";

/**
 * Admit an automation context and retain its supervisor slot until the
 * acquirer releases that context after its subprocess settles.
 *
 * @returns The admitted context, or `null` when `resolveContext` declined (busy)
 * @throws {@link JobNotStartedError} when a hold or shutdown drain kept the run
 *   from starting, which is not the same as busy: the occurrence stays due
 */
export async function withSupervisorSlot(
  resolveContext: () => Promise<AutomationRunContext | null>,
  supervisor: TaskSupervisor,
  request: {
    source: string;
    kind: "automation" | "estimation";
    repo?: string;
    checkoutClass: "shared_base" | "workspace";
  },
): Promise<AutomationRunContext | null> {
  let admit!: (context: AutomationRunContext | null) => void;
  let rejectAdmission!: (error: unknown) => void;
  const admitted = new Promise<AutomationRunContext | null>((resolve, reject) => {
    admit = resolve;
    rejectAdmission = reject;
  });
  let releaseSlot!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseSlot = resolve;
  });

  const scheduled = supervisor.schedule({
    id: randomUUID(),
    ...request,
    run: async (signal) => {
      const context = await resolveContext();
      if (!context) {
        admit(null);
        return;
      }
      if (signal.aborted) {
        await context.release();
        throw new JobNotStartedError("The worker stopped while preparing the scheduled run.");
      }
      const releaseContext = context.release;
      let released = false;
      admit({
        ...context,
        release: async () => {
          if (released) return;
          released = true;
          try {
            await releaseContext();
          } finally {
            releaseSlot();
          }
        },
      });
      await held;
    },
  });
  void scheduled.catch(rejectAdmission);
  return admitted;
}

/** The repository an automation runs in: its own, or the only one there is. */
function automationRepoName(
  config: WorkspaceConfig,
  automation: AutomationConfig,
): string | undefined {
  return automation.repo ?? (config.repos.length === 1 ? config.repos[0]?.name : undefined);
}

/** Whether `max_open_prs` holds a scheduled run that would open a pull request. */
function isAtOpenPrLimit(repo: string | undefined, automation: AutomationConfig): boolean {
  if (!repo || !automation.openPr) return false;
  return (getOpenPrLimiter()?.holdReason(repo) ?? null) !== null;
}

/**
 * Count an `open_pr = true` run against its repository's `max_open_prs` from
 * admission until its context is released. "Run now" counts but is not held; a
 * trial opens no pull request, so it does neither.
 */
async function withOpenPrReservation(
  run: { repo: string | undefined; automation: AutomationConfig; trigger: AutomationTrigger },
  resolveContext: () => Promise<AutomationRunContext | null>,
): Promise<AutomationRunContext | null> {
  const { repo, automation, trigger } = run;
  if (!repo || !automation.openPr || trigger === "trial") return resolveContext();
  if (trigger === "scheduled" && isAtOpenPrLimit(repo, automation)) {
    throw new JobNotStartedError(`${repo} is at max_open_prs.`);
  }
  const releaseRoom = getOpenPrLimiter()?.reserve(repo, { kind: "automation" });
  let context: AutomationRunContext | null = null;
  try {
    context = await resolveContext();
  } finally {
    if (!context) releaseRoom?.();
  }
  if (!context) return null;
  const { release } = context;
  return {
    ...context,
    release: async () => {
      try {
        await release();
      } finally {
        releaseRoom?.();
      }
    },
  };
}

/** The worker's automation and estimation schedulers. */
export interface ScheduledAcquirers {
  automations: AutomationAcquirer;
  estimations: EstimationAcquirer;
}

/**
 * Build the automation and estimation schedulers and reconcile their entries
 * on every accepted reload.
 *
 * @param options.config - Live workspace config; startup already rejected
 *   semantic automation problems (see `resolveFleetAutomations`)
 */
export function buildScheduledAcquirers(options: {
  runtime: WorkerReloadRegistry;
  config: WorkspaceConfig;
  workspaceDir: string;
  dbPath: string;
  repoManager: RepoManagerLike;
  supervisor: TaskSupervisor;
}): ScheduledAcquirers {
  const { runtime, config, workspaceDir, dbPath, repoManager, supervisor } = options;
  const automations = new AutomationAcquirer({
    automations: resolveFleetAutomations(config).automations,
    dbPath,
    workspaceDir,
    admissionsBlocked: () => supervisor.admissionsBlocked(),
    // Each automation's `open_pr` decides PR creation — workspace-level
    // `worker_task_args` (`--create-pr --auto-review`) applies only when the
    // schedule opts in, and off/omitted runs get `--no-git` instead.
    automationArgs: (automation) => automationTaskArgs(automation, fleetTaskArgs(config)),
    isHeld: (automation) => {
      const repo = automationRepoName(config, automation);
      return isRepoHeld(repo) || isAtOpenPrLimit(repo, automation);
    },
    resolveTrial: (request, entries) => resolveTrial(config, entries, request),
    harnessBlockedUntil: (automation) =>
      automationHarnessBlockedUntil(config, workspaceDir, automation),
    resolveContext: async (automation, trigger) => {
      const repo = automation.repo
        ? findRepo(config, automation.repo)
        : config.repos.length === 1
          ? config.repos[0]
          : undefined;
      return withOpenPrReservation({ repo: repo?.name, automation, trigger }, () =>
        withSupervisorSlot(
          () => resolveWorkspaceAutomationContext(automation, config, workspaceDir, repoManager),
          supervisor,
          {
            source: `automation:${automation.id}`,
            kind: "automation",
            repo: repo?.name,
            checkoutClass: repo ? "shared_base" : "workspace",
          },
        ),
      );
    },
  });

  const estimations = new EstimationAcquirer({
    estimations: scheduledEstimations(config),
    dbPath,
    admissionsBlocked: () => supervisor.admissionsBlocked(),
    // A sweep reads the tracker without a repository, so none makes it public.
    isHeld: (estimation) => isRepoHeld(undefined, `estimation ${estimation.id}`),
    harnessBlockedUntil: (estimation) =>
      estimationHarnessBlockedUntil(config, workspaceDir, estimation),
    resolveContext: (estimation) =>
      withSupervisorSlot(
        // `config` is the live instance reloads mutate, and the acquirer
        // hands over the current entry, so a reloaded `team` applies to the
        // next occurrence.
        async () => resolveWorkspaceEstimationContext(estimation, config, workspaceDir),
        supervisor,
        {
          source: `estimation:${estimation.id}`,
          kind: "estimation",
          checkoutClass: "workspace",
        },
      ),
  });

  // Reload: problems were surfaced by the reload gate; offending entries do
  // not schedule.
  runtime.onConfigApplied((updated) => {
    automations.applyAutomations(resolveFleetAutomations(updated).automations);
    estimations.applyEstimations(scheduledEstimations(updated));
  });
  return { automations, estimations };
}
