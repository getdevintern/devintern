import type { InjectedTaskStore } from "../state/injected-tasks";
import type { ScheduledRetryStore } from "../state/run-retry";
import type { WorkspaceConfig } from "./config";
import { exitWorkerStartupPermanently } from "../worker/startup";
import { isAutomationsOnly } from "./worker-mode";

/**
 * Whether the workspace config itself contains ongoing work. An
 * automations-only worker counts only its `[[automations]]`.
 */
export function workspaceHasConfiguredWork(
  config: WorkspaceConfig,
  multiTeam: boolean,
  initialQuery: string | undefined,
): boolean {
  if (isAutomationsOnly(config)) return config.automations.length > 0;
  return (
    multiTeam ||
    Boolean(initialQuery) ||
    config.automations.length > 0 ||
    config.estimations.length > 0 ||
    config.errorMonitors.some((source) => source.enabled)
  );
}

/**
 * Whether startup has any work to keep the worker alive.
 *
 * Scheduled dashboard retries and queued/in-flight injected tasks are the
 * exceptions to the task-query requirement: the worker can still run to drain
 * them (and to recover an interrupted injected row under the post-lock hook).
 * A `running` injected row counts here because only that hook can resume or
 * fail it.
 */
export function workspaceHasStartupWork(
  config: WorkspaceConfig,
  retryQueue: Pick<ScheduledRetryStore, "hasPending">,
  injectedTasks: Pick<InjectedTaskStore, "hasPending" | "listRunning">,
  multiTeam: boolean,
  initialQuery: string | undefined,
): boolean {
  return (
    workspaceHasConfiguredWork(config, multiTeam, initialQuery) ||
    retryQueue.hasPending() ||
    injectedTasks.hasPending() ||
    injectedTasks.listRunning().length > 0
  );
}

/**
 * Exit when workspace mode has no work configured.
 *
 * Scheduled dashboard retries and queued/in-flight injected tasks are the
 * exceptions: the worker can still run to drain them (and to recover an
 * interrupted injected row under the post-lock hook).
 */
export function assertWorkspaceHasWork(
  config: WorkspaceConfig,
  retryQueue: Pick<ScheduledRetryStore, "hasPending">,
  injectedTasks: Pick<InjectedTaskStore, "hasPending" | "listRunning">,
  multiTeam: boolean,
  initialQuery: string | undefined,
): void {
  const automationsOnly = isAutomationsOnly(config);
  if (!workspaceHasStartupWork(config, retryQueue, injectedTasks, multiTeam, initialQuery)) {
    console.error(
      automationsOnly
        ? '❌ [workspace].mode = "automations_only" needs at least one [[automations]] entry in workspace.toml.'
        : "❌ Workspace mode needs a task query: set [defaults].task_query in workspace.toml.",
    );
    exitWorkerStartupPermanently();
  }
  if (workspaceHasConfiguredWork(config, multiTeam, initialQuery)) return;

  console.warn(
    automationsOnly
      ? "⚠️  No automations configured; the automations-only worker will only drain scheduled retries and injected tasks."
      : "⚠️  No task query or automations configured; the worker will only drain scheduled retries and injected tasks.",
  );
}
