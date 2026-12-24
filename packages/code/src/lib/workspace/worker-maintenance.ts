/**
 * Periodic housekeeping a long-lived fleet worker runs besides its acquirers:
 * pruning settled `worker add` rows and sweeping stale worktrees. Each
 * sweeper's timer is unref'd and released through the worker runtime's stop
 * hooks.
 */

import { mkdirSync } from "fs";

import { parseEnvInteger } from "../config/env-integer";
import type { InjectedTaskStore } from "../state/injected-tasks";
import { cleanupStaleReviewWorktrees, reviewWorktreeIdleCap } from "../utils/review-worktree";
import { reviewWorktreeBasePath } from "../utils/review-worktree-location";
import type { RepoConfig } from "./config";
import type { RepoManagerLike } from "./fleet-executor";
import { automationsDir, injectedTasksDir } from "./paths";

/**
 * How long settled (`done`/`failed`) injected-task rows are retained before a
 * startup prune removes them: `WORKER_INJECTED_TASK_RETENTION_DAYS`, default 30.
 */
function injectedTaskRetentionMs(): number {
  return (
    parseEnvInteger("WORKER_INJECTED_TASK_RETENTION_DAYS", 30, { min: 0 }) * 24 * 60 * 60 * 1000
  );
}

/** Startup/periodic retention sweep: bound the injected-task table and files a long-lived daemon fills. */
export function pruneInjectedTasks(
  store: InjectedTaskStore,
  retentionMs: number = injectedTaskRetentionMs(),
): void {
  const pruned = store.pruneSettled(retentionMs);
  if (pruned > 0) {
    console.log(`🧹 [fleet] pruned ${pruned} settled injected task row(s)`);
  }
}

/** Interval between periodic injected-task prunes (1 hour). */
export const INJECTED_TASK_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Create the workspace directories agent sandboxes grant write access to.
 *
 * A sandbox grant only applies to paths that already exist, and a sandboxed
 * agent needs `injected/` (ad-hoc `worker add` prompts) plus `automations/`
 * (automation cursors) writable before its first run. The worker owns these
 * directories, so it creates them at startup.
 *
 * @param workspaceDir - Workspace home.
 */
export function ensureAgentWritableWorkspaceDirs(workspaceDir: string): void {
  for (const dir of [injectedTasksDir(workspaceDir), automationsDir(workspaceDir)]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/**
 * Keep pruning settled injected tasks (and their prompt files) while the
 * worker runs.
 *
 * The startup sweep alone misses rows that settle while the worker stays up,
 * so a long-lived daemon would accumulate rows and prompt files until the next
 * restart. The returned timer is unref'd so it never keeps the process alive.
 */
export function startInjectedTaskSweeper(
  store: InjectedTaskStore,
  retentionMs: number | (() => number) = injectedTaskRetentionMs,
  intervalMs: number = INJECTED_TASK_SWEEP_INTERVAL_MS,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    const activeRetention = typeof retentionMs === "function" ? retentionMs() : retentionMs;
    try {
      pruneInjectedTasks(store, activeRetention);
    } catch (error) {
      console.warn(`⚠️  [fleet] periodic injected-task prune failed: ${(error as Error).message}`);
    }
  }, intervalMs);
  timer.unref?.();
  return timer;
}

/** Interval between periodic stale-worktree sweeps (1 hour). */
export const WORKTREE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Sweep every configured repo's stale worktrees once.
 *
 * Shared by the startup sweep and the periodic sweeper.
 *
 * @returns Total worktrees removed across all repos.
 */
export async function sweepAllWorktrees(
  repos: RepoConfig[],
  repoManager: RepoManagerLike,
  ttlDays: number,
): Promise<number> {
  let removedTotal = 0;
  for (const repo of repos) {
    const removed = await repoManager.sweepStaleWorktrees(repo.name, ttlDays);
    removedTotal += removed.length;
    if (removed.length > 0) {
      console.log(`🧹 [fleet] swept ${removed.length} stale worktree(s) for ${repo.name}`);
    }
  }
  return removedTotal;
}

/**
 * Start periodic stale-worktree sweeps.
 *
 * The startup sweep alone misses worktrees that age past the TTL while the
 * worker keeps running, so a long-lived worker would accumulate failed-run
 * worktrees until the next restart. The returned timer is unref'd so it
 * never keeps the process alive on its own.
 */
export function startWorktreeSweeper(
  repos: RepoConfig[] | (() => RepoConfig[]),
  repoManager: RepoManagerLike,
  ttlDays: number | (() => number),
  intervalMs: number = WORKTREE_SWEEP_INTERVAL_MS,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    const activeRepos = typeof repos === "function" ? repos() : repos;
    const activeTtlDays = typeof ttlDays === "function" ? ttlDays() : ttlDays;
    sweepAllWorktrees(activeRepos, repoManager, activeTtlDays).catch((error) =>
      console.warn(`⚠️  [fleet] periodic worktree sweep failed: ${(error as Error).message}`),
    );
  }, intervalMs);
  timer.unref?.();
  return timer;
}

/**
 * Remove PR review worktrees that are past their idle age or over the
 * per-repository cap.
 *
 * PR jobs run the same cleanup before they start, but a worker with no new PR
 * work would keep the last ones on disk indefinitely. Best-effort: a failure
 * is logged, never thrown.
 *
 * @param maxConcurrencyPerRepo - Per-repo job limit, which sizes the idle cap
 */
export async function sweepIdleReviewWorktrees(maxConcurrencyPerRepo: number): Promise<void> {
  try {
    await cleanupStaleReviewWorktrees(reviewWorktreeBasePath(), {
      idleCap: reviewWorktreeIdleCap(maxConcurrencyPerRepo),
    });
  } catch (error) {
    console.warn(`⚠️  [fleet] review worktree sweep failed: ${(error as Error).message}`);
  }
}

/** Run {@link sweepIdleReviewWorktrees} periodically; the timer is unref'd. */
export function startReviewWorktreeSweeper(
  maxConcurrencyPerRepo: () => number,
  intervalMs: number = WORKTREE_SWEEP_INTERVAL_MS,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    void sweepIdleReviewWorktrees(maxConcurrencyPerRepo());
  }, intervalMs);
  timer.unref?.();
  return timer;
}
