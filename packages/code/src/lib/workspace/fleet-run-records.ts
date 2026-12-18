/**
 * Best-effort run records for task attempts that fail before or after the CLI
 * child can close its own run row: worktree setup failures and stopped tasks.
 */

import { existsSync, readFileSync } from "node:fs";

import { RunStore } from "../state/run-recorder";
import type { RunRecord } from "../state/run-recorder";
import { preserveDeferredWork } from "../task/preserve-deferred-work";
import { failureFromError } from "../state/run-outcome";
import { resolveRunIdentity } from "../task/run-identity";

/** Cap the description snapshot read from an ad-hoc task file. */
const MAX_SETUP_FAILURE_DESCRIPTION = 20_000;

/**
 * Record a failed run for a task whose worktree setup failed before the task
 * subprocess (which normally owns the run record) could start.
 *
 * Best-effort: recording must never mask the setup failure itself.
 */
export function recordSetupFailedRun(input: {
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

/** Settle a stopped task's run `abandoned`, as `worker cancel` does. Best-effort. */
export function abandonStoppedRun(dbPath: string, taskKey: string, notBefore: number): void {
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
 * Preserve the uncommitted work left in a dead task child's worktree (same
 * local-commit-or-keep path as #1057's deferred runs), then record where it
 * went on the already-settled run.
 */
export async function preserveDeadTaskWork(input: {
  deadRun: RunRecord;
  taskKey: string;
  dbPath: string;
  worktree: string;
  autoCommit: boolean;
  scope: string;
}): Promise<void> {
  const { deadRun, taskKey, dbPath, worktree, autoCommit, scope } = input;
  if (!deadRun.branch) return;
  try {
    const preserved = await preserveDeferredWork({
      taskKey,
      runId: deadRun.id,
      branch: deadRun.branch,
      autoCommit,
      disposable: true,
      cwd: worktree,
    });
    if (preserved.kind === "none") return;
    const store = new RunStore(dbPath);
    try {
      store.setRunWork(
        deadRun.id,
        preserved.kind === "committed"
          ? { status: "saved", ref: preserved.branch }
          : { status: "kept", ref: preserved.path },
      );
    } finally {
      store.close();
    }
  } catch (error) {
    console.warn(
      `⚠️  ${scope} could not preserve ${taskKey}'s work after its process died: ${(error as Error).message}`,
    );
  }
}
