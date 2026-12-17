/**
 * `usage_limit_resume`: whether a task a usage limit interrupted mid-run fails
 * over to the next agent harness or waits for the one it was running on.
 */

import {
  clearUsageLimitWait,
  readUsageLimitWait,
  recordUsageLimitWait,
} from "../state/usage-limit-waits";
import { getWorkerFailover } from "../worker/failover";
import { quotaHeldPreferredHarness } from "../worker/harness-route";
import type { UsageLimitWaitOptions } from "../worker/harness-route";
import { findRepo, findTeam } from "./config";
import type { RepoConfig, TeamConfig, UsageLimitResume, WorkspaceConfig } from "./config";
import { buildRepoRunEnv } from "./env";
import { workspaceDbPath } from "./paths";

/** Team entry over repo entry over `[defaults]`, matching how their env layers. */
export function resolveUsageLimitResume(
  config: WorkspaceConfig,
  repo: RepoConfig | undefined,
  team: TeamConfig | undefined,
): UsageLimitResume {
  return (
    team?.usageLimitResume ??
    repo?.usageLimitResume ??
    config.defaults.usageLimitResume ??
    "failover"
  );
}

/**
 * Harness a task is waiting for, or undefined when no usage limit interrupted
 * it or the live config no longer says `wait` for it.
 *
 * @param task.team - Team that acquired the task (the wait's key)
 * @param task.settingTeam - Team whose setting applies, when it is not the
 *   acquiring one (an ad-hoc task borrowing a team's credentials)
 */
export function waitingHarnessFor(
  config: WorkspaceConfig,
  workspaceDir: string,
  task: { taskKey: string; team?: string; settingTeam?: string },
): string | undefined {
  const wait = readUsageLimitWait(workspaceDbPath(workspaceDir), task.taskKey, task.team);
  if (!wait) return undefined;
  const teamName = task.settingTeam ?? task.team;
  const team = teamName ? findTeam(config, teamName) : undefined;
  const mode = resolveUsageLimitResume(config, findRepo(config, wait.repo), team);
  return mode === "wait" ? wait.harness : undefined;
}

/**
 * How one fleet run picks its harness: a task's own pin, else
 * `usage_limit_resume = "wait"` (with the harness it already waits for, if
 * any), else plain failover. `pinnedHarness` is what pickup is gated on.
 */
export function usageLimitWaitFor(
  deps: { config: WorkspaceConfig; workspaceDir: string; team?: TeamConfig },
  options: { agentSelection?: { harness?: string }; runOrigin?: string },
  run: { taskKey: string; repo: RepoConfig; team: TeamConfig | undefined },
): {
  pinnedHarness?: string;
  runOptions: { harnessPin?: string; usageLimitWait?: UsageLimitWaitOptions };
} {
  const pin = options.agentSelection?.harness;
  if (pin) return { pinnedHarness: pin, runOptions: { harnessPin: pin } };
  if (resolveUsageLimitResume(deps.config, run.repo, run.team) !== "wait")
    return { runOptions: {} };
  const team = deps.team?.name;
  const harness = waitingHarnessFor(deps.config, deps.workspaceDir, {
    taskKey: run.taskKey,
    team,
    settingTeam: run.team?.name,
  });
  const usageLimitWait: UsageLimitWaitOptions = {
    ...(harness ? { harness } : {}),
    onWaitEnded: () => clearUsageLimitWait(workspaceDbPath(deps.workspaceDir), run.taskKey, team),
    onWait: (limited) => {
      recordUsageLimitWait(workspaceDbPath(deps.workspaceDir), {
        taskKey: run.taskKey,
        team,
        repo: run.repo.name,
        harness: limited,
        adHoc: options.runOrigin === "local",
      });
    },
  };
  // A task that has not started yet follows the same quota hold its child
  // route would apply: record the wait and gate before a worktree is made.
  let heldHarness: string | undefined;
  if (!harness) {
    const failover = getWorkerFailover();
    if (failover) {
      try {
        const env = buildRepoRunEnv(run.repo, run.team, deps.workspaceDir);
        heldHarness = quotaHeldPreferredHarness(failover, env);
      } catch {
        // An unreadable env file fails the run itself, with its own message.
      }
    }
  }
  if (heldHarness) usageLimitWait.onWait(heldHarness);
  return { pinnedHarness: harness ?? heldHarness, runOptions: { usageLimitWait } };
}
