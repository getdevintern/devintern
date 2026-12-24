/**
 * Dashboard retry drain wiring: runs each scheduled retry through the fleet
 * executor and, for tracker tickets, the source's native-blocker gate.
 */

import { parseEnvInteger } from "../config/env-integer";
import type { ScheduledRetryStore } from "../state/run-retry";
import { getWorkerFailover } from "../worker/failover";
import { findRepo, findTeam } from "./config";
import {
  createGatedFleetTaskExecutor,
  fleetTaskArgs,
  resolveActionedSource,
} from "./fleet-executor";
import type { FleetExecutorDeps } from "./fleet-executor";
import { workspaceDbPath } from "./paths";
import { repoHarnessWait } from "./repo-harness";
import { waitingHarnessFor } from "./usage-limit-resume";
import { RetryHeldError, RetryQueueAcquirer } from "./retry-acquirer";
import { isRepoHeld } from "../worker/repo-access";
import type { TrackerDependencyGate } from "./tracker-dependency-gate";

/**
 * Build the dashboard retry drain acquirer: claims durable retry rows and runs
 * each through the fleet executor with the persisted repo/team pinned and
 * `--force` prepended.
 */
export function buildRetryQueueAcquirer(
  deps: FleetExecutorDeps,
  store: ScheduledRetryStore,
  verbose?: boolean,
  dependencyGateFor?: (team: string | undefined) => TrackerDependencyGate | undefined,
): RetryQueueAcquirer {
  return new RetryQueueAcquirer({
    store,
    runDbPath: workspaceDbPath(deps.workspaceDir),
    execute: async (taskKey, routable, retry, queueClaim, onStart) => {
      const retryTeam = retry.team ? findTeam(deps.config, retry.team) : undefined;
      // Dashboard retries are tracker tickets: run them through their
      // source's native-blocker gate like a poll would, so a ticket still
      // waiting does not start out of order and a stacked one keeps its base
      // (the gate's verdict feeds `STACKED_ON_ENV`).
      const sourceGate = dependencyGateFor?.(retry.team);
      let blockedBy: string | undefined;
      let heldRepo: string | undefined;
      const dependencyGate: TrackerDependencyGate | undefined = sourceGate
        ? async (key, repo) => {
            const outcome = await sourceGate(key, repo);
            if (outcome.kind !== "ready") blockedBy = outcome.reason;
            return outcome;
          }
        : undefined;
      const result = await createGatedFleetTaskExecutor(
        {
          ...deps,
          ...(retryTeam ? { team: retryTeam } : {}),
          actionedSource: resolveActionedSource(deps.config, retryTeam),
        },
        // The persisted repo/team make retries deterministic even when
        // task keys overlap or the original route depended on labels.
        {
          extraArgs: () => ["--force", ...fleetTaskArgs(deps.config)],
          repo: retry.repo,
          queueClaim,
          source: "retry",
          // Pin the run this retry targets so session pickup resumes its
          // branch and prior report instead of the just-opened run.
          pickupRunId: retry.runId,
          dependencyGate,
          onStart,
          onDeferred: (reason, repo) => {
            if (reason === "repo_held") heldRepo = repo;
          },
        },
      )(taskKey, routable);
      // A held repository keeps the row pending until it becomes eligible.
      if (heldRepo) throw new RetryHeldError(heldRepo);
      if (result === "waiting") {
        // Settle the row instead of requeueing it: the drain stops at a
        // deferred row, so a long wait would hold up every later retry. The
        // poller still re-checks the ticket and starts it once unblocked.
        throw new Error(`not started, ${blockedBy ?? "blockers not satisfied"}`);
      }
      return result;
    },
    intervalSeconds: parseEnvInteger("WORKER_RETRY_INTERVAL_SECONDS", 5, { min: 1 }),
    isPaused: () => getWorkerFailover()?.allExhausted() ?? false,
    isRepoHeld,
    ownChainWait: (retry) => {
      const waitingFor = waitingHarnessFor(deps.config, deps.workspaceDir, {
        taskKey: retry.taskKey,
        team: retry.team,
      });
      if (waitingFor) return getWorkerFailover()?.limitedUntil(waitingFor) ?? null;
      const repo = retry.repo ? findRepo(deps.config, retry.repo) : undefined;
      const team = retry.team ? findTeam(deps.config, retry.team) : undefined;
      return repo ? repoHarnessWait(repo, team, deps.workspaceDir) : undefined;
    },
    verbose,
  });
}
