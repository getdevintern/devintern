/**
 * Worker startup recovery: steps that settle what a previous (dead) worker
 * left behind before any acquirer is constructed or polls. Run by
 * `runWorkspaceWorker` in this order: tracker settings migration, then
 * orphaned-run recovery.
 */

import { existsSync } from "fs";
import { join } from "path";

import { parseEnvInteger } from "../config/env-integer";
import { recoverOrphanedTaskRuns, resolveStatusName } from "../worker/orphan-recovery";
import type { OrphanRecoveryResult } from "../worker/orphan-recovery";
import { buildTeamOrphanTrackers } from "./orphan-team-trackers";
import { RunStore } from "../state/run-recorder";
import type { RunRecord } from "../state/run-recorder";
import { readImplementationReport } from "../state/session-pickup";
import { RetryStateStore } from "../state/retry-state";
import { ScheduledRetryStore } from "../state/run-retry";
import type { TaskTrackerClient } from "../trackers/client";
import { findRepo } from "./config";
import type { WorkspaceConfig } from "./config";
import { migrateCommittedTrackerSettings } from "./migrate-checkout";
import { loadWorkspaceTrackerSettings } from "./tracker-settings";
import { worktreesDir } from "./paths";
import { BASE_WORKTREE_NAME, RepoManager } from "./repo-manager";
import { Utils } from "../utils";

/** A repo's shared base worktree under the workspace home. */
export function baseWorktreePath(workspaceDir: string, repo: string): string {
  return join(worktreesDir(workspaceDir), repo, BASE_WORKTREE_NAME);
}

/** Orphaned-run feedback cutoff: `WORKER_ORPHAN_MAX_AGE_HOURS`, default 7 days. */
function orphanMaxAgeMs(): number {
  return parseEnvInteger("WORKER_ORPHAN_MAX_AGE_HOURS", 24 * 7, { min: 0 }) * 60 * 60 * 1000;
}

/**
 * One-time startup migration: copy committed `settings.json` tracker sections
 * from every repo's base worktree (and the workspace home) into
 * `workspace.toml` `[trackers]` (new keys only), so status names no longer
 * depend on what each repo checks in. No git work: only existing directories
 * are read.
 */
export function migrateWorkspaceTrackerSettings(
  config: WorkspaceConfig,
  workspaceDir: string,
): void {
  const settingsDirs = [
    ...config.repos.map((repo) => baseWorktreePath(workspaceDir, repo.name)).filter(existsSync),
    workspaceDir,
  ];
  for (const dir of settingsDirs) migrateCommittedTrackerSettings(workspaceDir, dir);
}

/**
 * Recover task runs left in progress by a previous (dead) worker before any
 * acquirer picks up new tickets: reap them and give their tickets the
 * graceful-shutdown feedback (failure comment + move back to To Do). Also
 * settles dashboard-scheduled retry rows left `running` by the crash.
 *
 * Replaces the old reap-only startup sweep, which also only ran when GitHub
 * credentials were configured; recovery here covers every workspace.
 */
export async function recoverOrphanedWorkspaceRuns(options: {
  config: WorkspaceConfig;
  workspaceDir: string;
  dbPath: string;
}): Promise<OrphanRecoveryResult> {
  const { config, workspaceDir, dbPath } = options;
  const runStore = new RunStore(dbPath);
  let retryStore: RetryStateStore | null = null;
  let recovery: OrphanRecoveryResult = {
    reaped: 0,
    recovered: 0,
    skipped: 0,
    resumable: [],
    deferredRunIds: [],
  };
  try {
    const hasTaskOrphans =
      runStore.listRuns({ status: "in_progress", origin: "task", limit: 1 }).length > 0;

    const multiTeam = (config.teams?.length ?? 0) > 0;
    let tracker: TaskTrackerClient | undefined;
    if (hasTaskOrphans && !multiTeam) {
      try {
        const { TaskTrackerManager } = await import("../trackers/manager");
        tracker = new TaskTrackerManager().getClient();
      } catch (error) {
        console.warn(
          `⚠️  [fleet] could not initialize the tracker to recover orphaned tickets: ${
            (error as Error).message
          }`,
        );
      }
    }

    // Status names come from workspace.toml [trackers] (migrated from any
    // committed settings.json by migrateWorkspaceTrackerSettings beforehand).
    const settings = loadWorkspaceTrackerSettings(workspaceDir) ?? config.trackerSettings ?? null;
    const trackerType = config.defaults.tracker || "multi-team";
    retryStore = new RetryStateStore(dbPath);
    // Multi-team: map each orphan to the team that acquired it. A failure here
    // must not skip the reap below, so it degrades to reap-only.
    let trackerFor: Awaited<ReturnType<typeof buildTeamOrphanTrackers>> | undefined;
    if (hasTaskOrphans && multiTeam) {
      try {
        trackerFor = await buildTeamOrphanTrackers(
          config,
          workspaceDir,
          runStore.listRuns({ status: "in_progress", origin: "task" }),
          (teamTracker, projectKey, field) =>
            resolveStatusName(settings, teamTracker, projectKey, field),
        );
      } catch (error) {
        console.warn(
          `⚠️  [fleet] could not map orphaned task runs to their teams: ${(error as Error).message}`,
        );
        trackerFor = () => undefined;
      }
    }

    // Cheap local base: config wins, else the clone's cached origin/HEAD, so a
    // repo with no resumable work costs no network on startup. The cached value
    // is only a hint (`origin/HEAD` is written when the bare clone is created
    // and `git fetch` never refreshes it, so it can still name the repo's *old*
    // default branch); hasLandedCommits checks the conventional defaults too so
    // a rename cannot make an empty branch look resumable. Resolve each repo once.
    const repoManager = new RepoManager(workspaceDir);
    const resolvedBases = new Map<string, Promise<string>>();
    const baseBranchFor = (repo: string): Promise<string> => {
      const configured = findRepo(config, repo)?.defaultBranch;
      if (configured) {
        return Promise.resolve(configured);
      }
      let pending = resolvedBases.get(repo);
      if (!pending) {
        pending = Utils.getCachedDefaultBranch({ cwd: baseWorktreePath(workspaceDir, repo) });
        resolvedBases.set(repo, pending);
      }
      return pending;
    };
    // Candidate bases for a report-less pickup. A configured default branch is
    // authoritative. Otherwise the clone's cached origin/HEAD is the starting
    // point, but it can name the repo's *old* default (`git fetch` never
    // refreshes origin/HEAD) and a branch cut from the new default would then
    // look like it carried upstream commits as its own work. Requiring the
    // branch to be ahead of every conventional remote default that exists
    // locally avoids a network probe while covering that rename (the original
    // iteration-3 live `ls-remote` check added up to 5s per repo to startup).
    const conventionalBases = ["main", "master"];
    const baseCandidates = new Map<string, Promise<string[]>>();
    const baseCandidatesFor = (repo: string, repoCwd: string): Promise<string[]> => {
      let pending = baseCandidates.get(repo);
      if (!pending) {
        pending = (async () => {
          const base = await baseBranchFor(repo);
          if (findRepo(config, repo)?.defaultBranch) {
            return [base];
          }
          const candidates = [base];
          for (const name of conventionalBases) {
            if (name === base) continue;
            if (await Utils.gitRefExists(`refs/remotes/origin/${name}`, { cwd: repoCwd })) {
              candidates.push(`origin/${name}`);
            }
          }
          return candidates;
        })();
        baseCandidates.set(repo, pending);
      }
      return pending;
    };

    // Report-less pickup decisions compare commits against remote refs. Refresh
    // each affected repo once, in parallel, before recovery so the probe sees
    // refs current as of the crash instead of whatever the last run fetched.
    // The timeout bounds an unreachable remote to one wait for all repos, and
    // the cached refs remain the fallback when it fails.
    const probeRepos = new Set<string>();
    try {
      for (const run of runStore.listRuns({ status: "in_progress", origin: "task" })) {
        if (
          run.repo &&
          run.branch &&
          existsSync(baseWorktreePath(workspaceDir, run.repo)) &&
          existsSync(repoManager.bareClonePath(run.repo)) &&
          !readImplementationReport(runStore, run.id)
        ) {
          probeRepos.add(run.repo);
        }
      }
    } catch {
      // Best-effort: recovery still probes the refs already on disk.
    }
    await Promise.allSettled(
      [...probeRepos].map(async (repo) => {
        try {
          await repoManager.fetch(repo, { timeoutMs: 5000 });
        } catch (error) {
          console.warn(
            `⚠️  [fleet] could not refresh refs for ${repo} before orphan recovery: ${
              (error as Error).message
            }`,
          );
        }
      }),
    );

    recovery = await recoverOrphanedTaskRuns({
      runStore,
      tracker,
      ...(trackerFor ? { trackerFor } : {}),
      trackerType,
      getInProgressStatus: (projectKey) =>
        resolveStatusName(settings, trackerType, projectKey, "inProgressStatus"),
      getTodoStatus: (projectKey) =>
        resolveStatusName(settings, trackerType, projectKey, "todoStatus"),
      recordAttempt: (rowKey, type, description) =>
        retryStore?.recordIncompleteAttempt(rowKey, type, description),
      maxAgeMs: orphanMaxAgeMs(),
      // Probe the run's repo base worktree so orphan recovery decides
      // resume/fresh with the same ref check the pipeline uses. A missing
      // repo/worktree falls back to trusting the record rather than dropping a
      // legitimate resume.
      branchExists: async (branch, run) => {
        const repoCwd = run.repo ? baseWorktreePath(workspaceDir, run.repo) : undefined;
        if (!repoCwd || !existsSync(repoCwd)) {
          return true;
        }
        return (
          (await Utils.gitRefExists(`refs/heads/${branch}`, { cwd: repoCwd })) ||
          (await Utils.gitRefExists(`refs/remotes/origin/${branch}`, { cwd: repoCwd }))
        );
      },
      // A run interrupted before the implementation stage was persisted can
      // still hold real commits. Verify them against the repo's base branch so
      // orphan recovery resumes that work instead of restarting it. Without a
      // checkout to inspect, stay conservative and do not claim resumable work.
      hasLandedCommits: async (branch, run) => {
        const repoCwd = run.repo ? baseWorktreePath(workspaceDir, run.repo) : undefined;
        if (!repoCwd || !run.repo || !existsSync(repoCwd)) {
          return false;
        }
        const repoName = run.repo;
        // The branch must carry commits beyond every plausible base. A stale
        // cached origin/HEAD (old default branch) would otherwise make commits
        // that belong to the repo's new default look like the branch's own
        // work and resume an empty branch. A configured base is authoritative;
        // otherwise main/master are checked too (see baseCandidatesFor).
        const bases = await baseCandidatesFor(repoName, repoCwd);
        for (const baseBranch of bases) {
          if (!(await Utils.hasCommitsAhead(branch, baseBranch, { cwd: repoCwd }))) {
            return false;
          }
        }
        return true;
      },
    });

    // Dashboard-scheduled retries claimed by the previous worker: settle the
    // rows so the dashboard's per-task guard unblocks (the operator can
    // re-schedule) instead of reporting "already scheduled or running"
    // forever. The orphaned run itself was reaped above.
    const retryQueue = new ScheduledRetryStore(dbPath);
    try {
      // Settle rows left running by the dead worker first, so a task whose
      // interrupted retry was itself resumable can be re-queued just below.
      const orphans = retryQueue.failRunning(
        "worker restarted while this retry was running; schedule it again",
      );
      for (const orphan of orphans) {
        console.warn(
          `⚠️  [fleet] scheduled retry of ${orphan.taskKey} was interrupted by a worker restart`,
        );
      }

      // Session pickup: orphaned runs with complete recorded state are
      // re-queued as dashboard retries (drained by the retry acquirer with
      // `--force`), so the pipeline resumes their branch and prior report
      // instead of restarting from scratch. A run already covered by a pending
      // or running retry is skipped by the store; report that mismatch.
      const queuedPickups = scheduleOrphanPickups(retryQueue, recovery.resumable);
      if (queuedPickups < recovery.resumable.length) {
        console.warn(
          `⚠️  [fleet] ${recovery.resumable.length - queuedPickups} resumable run(s) not queued ` +
            "for pickup because a retry is already active for the task",
        );
      }
    } finally {
      retryQueue.close();
    }
  } finally {
    retryStore?.close();
    runStore.close();
  }
  return recovery;
}

/**
 * Enqueue a dashboard retry for every orphaned run whose recorded state can be
 * resumed. The retry acquirer drains these with `--force`, and the pipeline
 * reconstructs the branch and prior report (session pickup) instead of
 * restarting. Routing context (repo/team) is persisted so a retry lands in the
 * same checkout even when task keys overlap.
 *
 * @returns Number of pickups actually queued
 */
export function scheduleOrphanPickups(
  retryStore: Pick<ScheduledRetryStore, "schedule">,
  runs: RunRecord[],
): number {
  let queued = 0;
  for (const run of runs) {
    if (!run.taskKey) continue;
    const scheduled = retryStore.schedule({
      taskKey: run.taskKey,
      runId: run.id,
      ...(run.team ? { team: run.team } : {}),
      ...(run.repo ? { repo: run.repo } : {}),
      actor: "orphan-recovery",
    });
    if (scheduled.scheduled) {
      queued++;
      console.log(
        `♻️  [fleet] queued a session pickup for ${run.taskKey} ` +
          `(run #${run.id}, branch '${run.branch ?? "unknown"}')`,
      );
    }
  }
  return queued;
}
