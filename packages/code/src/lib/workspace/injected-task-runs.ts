/**
 * Run-record lookups for one ad-hoc task, shared by `worker add --resume`,
 * the dashboard's Resume action, cancellation, and startup recovery.
 *
 * Injected runs are always `origin: "local"`, tracker `local`, pinned to the
 * row's repo. Every caller scopes the lookup the same way, so "has a run" and
 * "already succeeded" mean the same thing on every surface.
 */

import { succeededRunCoversClaim } from "../state/injected-tasks";
import type { InjectedTask } from "../state/injected-tasks";
import { RunStore } from "../state/run-recorder";
import type { RunRecord } from "../state/run-recorder";
import { latestScopedTaskRun } from "../state/session-pickup";
import type { SessionPickupRunStore } from "../state/session-pickup";

/** The run scope every injected task's runs are recorded under. */
export function injectedRunScope(task: Pick<InjectedTask, "repo">) {
  return { origin: "local", tracker: "local", repo: task.repo } as const;
}

/** Latest run of an injected task from an open run store. */
export function latestInjectedTaskRun(
  runs: SessionPickupRunStore,
  task: Pick<InjectedTask, "taskKey" | "repo">,
): RunRecord | undefined {
  return latestScopedTaskRun(runs, task.taskKey, injectedRunScope(task));
}

/** Open the workspace run store read-only for one lookup (best-effort). */
function withRuns<T>(dbPath: string | undefined, fallback: T, read: (runs: RunStore) => T): T {
  if (!dbPath) return fallback;
  let runs: RunStore | undefined;
  try {
    runs = new RunStore(dbPath, { readonly: true });
    return read(runs);
  } catch {
    return fallback;
  } finally {
    try {
      runs?.close();
    } catch {
      // A diagnostic reader must not mask the caller's outcome.
    }
  }
}

/**
 * Whether a task has a recorded run, so a cancelled row's preserved branch can
 * be resumed. A task cancelled while pending has none.
 */
export function injectedTaskHasRun(
  dbPath: string | undefined,
  task: Pick<InjectedTask, "taskKey" | "repo">,
): boolean {
  return withRuns(dbPath, false, (runs) => latestInjectedTaskRun(runs, task) !== undefined);
}

/**
 * The current claim's run when it already succeeded, else undefined. A cancel
 * that arrives after the child recorded success (for example during worktree
 * cleanup) must not turn that success into a cancellation.
 */
export function succeededInjectedClaimRun(
  dbPath: string | undefined,
  task: Pick<InjectedTask, "taskKey" | "repo" | "startedAt">,
): RunRecord | undefined {
  return withRuns(dbPath, undefined, (runs) => {
    const latest = latestInjectedTaskRun(runs, task);
    return succeededRunCoversClaim(latest, task.startedAt) ? latest : undefined;
  });
}
