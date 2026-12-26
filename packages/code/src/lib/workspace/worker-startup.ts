/**
 * One-shot startup steps of the fleet worker that run before its sources are
 * built: process environment, preflight checks and banners, harness
 * failover, and the working-window pickup gate.
 */

import { createPickupGate } from "../worker/schedule";
import type { PickupGate, ScheduleSnapshot } from "../worker/schedule";
import { exitWorkerStartupPermanently } from "../worker/startup";
import { resolveGitHubAuth } from "@devintern/task-trackers";

import { probePushAccess } from "../code-host/github/push-probe";
import { warnUninstalledHarnessPins } from "../agent/selection";
import { stripTaskThreadEnv } from "../notifications/task-thread-target";
import { providerBlockedMessage } from "../worker/harness-block";
import { startWorkerFailover } from "../worker/failover";
import { harnessPinnedJobs } from "./config";
import type { WorkspaceConfig } from "./config";
import { applyWorkspaceProcessEnv } from "./env";
import type { RepoManagerLike } from "./fleet-executor";
import { repoCloneEnvs } from "./github-run-envs";
import { workspaceDbPath, workspaceRunNowPath } from "./paths";
import { runGitEnv } from "./repo-manager";

/**
 * Working windows (quiet hours): gate only the ready-task drain; reviews,
 * mentions, automations, and relay events stay on their normal paths.
 */
export function startWorkspacePickupGate(
  config: { worker: { schedule: Parameters<typeof createPickupGate>[0] } },
  workspaceDir: string,
): ReturnType<typeof createPickupGate> {
  const pickupGate = createPickupGate(config.worker.schedule, {
    runNowPath: workspaceRunNowPath(workspaceDir),
  });
  describePickupSchedule(pickupGate);
  attachPickupScheduleLogger(pickupGate);
  return pickupGate;
}

const PUSH_PERMISSION_HINT =
  "Pushes use the ambient git credential chain — when GITHUB_TOKEN is exported, " +
  "'gh auth git-credential' serves it instead of your keyring login. Grant " +
  "'Contents: Read and write' to that token (or switch the remote to SSH).";

/**
 * Probe push access for every configured GitHub HTTPS remote at worker
 * startup. GitHub read APIs cannot detect an under-scoped fine-grained PAT
 * (role APIs report the user's permissions, not the token's), so pushes are
 * exercised directly via a side-effect-free dry run against each bare clone.
 *
 * Never throws: auth problems are warnings, not startup failures —
 * review-only setups legitimately cannot push.
 */
export async function warnOnPushAuthIssues(
  config: WorkspaceConfig,
  workspaceDir: string,
  repoManager: RepoManagerLike,
): Promise<void> {
  for (const repo of config.repos) {
    if (!/^https:\/\/github\.com\//i.test(repo.remote)) {
      continue;
    }
    try {
      // As a run would: the credential may only be in a routing team's env.
      const runEnvs = repoCloneEnvs(config, repo, workspaceDir, process.env);
      const runEnv = runEnvs.find((env) => resolveGitHubAuth(env)) ?? runEnvs[0];
      const clonePath = await repoManager.ensureBareClone(repo, { runEnv });
      const env = runGitEnv({}, runEnv);
      const probe = await probePushAccess({ cwd: clonePath, ...(env ? { env } : {}) });
      if (probe.status === "ok") {
        console.log(`✅ [fleet] push access verified for ${repo.name}`);
        continue;
      }
      const reason = probe.message ? `: ${probe.message}` : "";
      if (probe.status === "permission") {
        console.warn(`⚠️  [fleet] ${repo.name} rejects pushes${reason}`);
        console.warn(`   💡 ${PUSH_PERMISSION_HINT}`);
      } else if (probe.status === "network") {
        console.warn(
          `⚠️  [fleet] could not verify push access for ${repo.name} (network)${reason}`,
        );
      } else {
        console.warn(`⚠️  [fleet] unexpected push-probe result for ${repo.name}${reason}`);
      }
    } catch (error) {
      // Clone failures surface later as real task errors; stay silent here.
      console.warn(`⚠️  [fleet] skipping push probe for ${repo.name}: ${(error as Error).message}`);
    }
  }
}

function formatClockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * Startup banner for working windows (quiet hours): what the windows are,
 * whether pickup is currently allowed, and when the next flip happens.
 */
export function describePickupSchedule(gate: PickupGate): void {
  const snapshot = gate.snapshot();
  if (!snapshot.enabled) {
    return;
  }
  const rules = [
    ...snapshot.active.map((spec) => `active ${spec}`),
    ...snapshot.blocked.map((spec) => `blocked ${spec}`),
  ].join(", ");
  console.log(`🕒 Working windows (${snapshot.timezone}): ${rules}`);
  const next = snapshot.nextChange;
  if (snapshot.pickupAllowed) {
    console.log(
      next
        ? `   New-task pickup is open now; it closes at ${formatClockTime(next.at)}.`
        : "   New-task pickup is open.",
    );
  } else {
    console.log(
      next
        ? `🌙 New-task pickup is paused until ${formatClockTime(next.at)} — in-flight tasks finish normally; \`devintern worker run-now\` drains immediately.`
        : "🌙 New-task pickup is paused — `devintern worker run-now` drains immediately.",
    );
  }
}

/** Log working-window flips exactly once per change (driven by poll ticks). */
export function attachPickupScheduleLogger(gate: PickupGate): void {
  gate.onChange((snapshot: ScheduleSnapshot) => {
    if (snapshot.pickupAllowed) {
      console.log(
        `☀️  [schedule] working window opened (${snapshot.active.join(", ")}, ${snapshot.timezone}); new-task pickup resumed`,
      );
    } else {
      const next = snapshot.nextChange;
      const until = next ? ` until ${formatClockTime(next.at)}` : "";
      console.log(
        `🌙 [schedule] outside the working window${until}; no new tracker tasks are picked up (in-flight tasks continue, other activity is unaffected)`,
      );
    }
  });
}

/** Start harness failover, logging when a usage limit pauses and resumes agent work. */
export async function startLoggedWorkerFailover(
  queue: NonNullable<Parameters<typeof startWorkerFailover>[0]>["queue"],
  quotaReservePercent?: number | (() => number),
): Promise<void> {
  await startWorkerFailover({
    queue,
    ...(quotaReservePercent === undefined ? {} : { quotaReservePercent }),
    onPause: ({ untilMs, harness, resetHint, reason }) => {
      const limit = reason === "quota" ? "is close to its usage limit" : "hit a usage limit";
      // A cooldown after a network refusal pauses too; say so.
      const blocked = resetHint ? undefined : providerBlockedMessage();
      const detail = blocked ? `cannot run (${blocked})` : limit;
      console.warn(
        `⏳ ${harness} ${detail}${resetHint ? ` (resets ${resetHint})` : ""} and no fallback harness is available. ` +
          `Deferring new agent work until ${new Date(untilMs).toISOString()}.`,
      );
    },
    onResume: () => {
      console.log("▶️  Usage-limit windows elapsed — resuming agent work on the available harness");
    },
  });
}

export function assertWorkerHasRepos(config: WorkspaceConfig, configPath: string): void {
  if (config.repos.length > 0) return;
  console.error(
    `❌ No repos configured for the worker in ${configPath}.\n` +
      "   Add [[repos]] entries without manual_only = true " +
      "(or run `devintern worker add-repo` inside an existing repo).",
  );
  exitWorkerStartupPermanently();
}

/** Log the configured agent concurrency and warn when jobs can run in parallel. */
export function logAgentConcurrency(config: WorkspaceConfig): void {
  const { maxConcurrency, maxConcurrencyPerRepo } = config.workspace.execution;
  console.log(
    `⚙️  Agent concurrency: ${maxConcurrency} global, ${maxConcurrencyPerRepo} per repository`,
  );
  if (maxConcurrency > 1 || maxConcurrencyPerRepo > 1) {
    console.warn(
      "⚠️  Concurrent jobs share host ports, processes, Docker, caches, and linked Git metadata.",
    );
  }
}

/** Export shared workspace values into `process.env` and return derived defaults. */
export function applyWorkspaceEnv(
  config: WorkspaceConfig,
  workspaceDir: string,
): { multiTeam: boolean; initialQuery: string | undefined; intervalSeconds: number } {
  // Shared workspace values serve GitHub/review consumers and the legacy
  // single-defaults tracker. Team clients use explicit composed env maps.
  applyWorkspaceProcessEnv(workspaceDir);
  // A worker started from a T3 Code thread shell must not attribute unrelated
  // dashboard or agent work to that thread (also covers a stale workspace .env).
  stripTaskThreadEnv(process.env);
  // In-process spawn sites (webhook reviews, hook fixes) build the sandbox
  // policy from this value; task subprocesses get it from `buildRepoEnv`.
  process.env.DEVINTERN_WORKSPACE_DIR = workspaceDir;
  const multiTeam = config.teams.length > 0;
  if (config.defaults.tracker) process.env.TASK_TRACKER = config.defaults.tracker;
  // In-process consumers (dashboard, run records) follow the fleet DB.
  process.env.WEBHOOK_QUEUE_DB = workspaceDbPath(workspaceDir);
  // Pins opt out of failover; warn here, after the workspace `.env` applies.
  warnUninstalledHarnessPins(harnessPinnedJobs(config));
  return {
    multiTeam,
    initialQuery: config.defaults.taskQuery,
    intervalSeconds: config.defaults.pollIntervalSeconds,
  };
}
