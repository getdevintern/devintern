/**
 * Pickup gates for repos and teams that run their own harness chain (see
 * `agent/run-harness-chain`). Their work follows that chain's usage-limit windows
 * and cooldowns, whatever state the worker's chain is in.
 */

import { runHarnessChain } from "../agent/run-harness-chain";
import { defaultHarnessBlockedUntil } from "../automation/acquirer";
import { getWorkerFailover } from "../worker/failover";
import { harnessChainBlockedUntil } from "../worker/harness-block";
import type { AutomationConfig } from "../automation/config";
import type { EstimationConfig } from "../automation/estimation-config";
import { findRepo, findTeam, resolveCredentialTeam } from "./config";
import type { RepoConfig, TeamConfig, WorkspaceConfig } from "./config";
import { buildRepoRunEnv, buildTeamWorkspaceContextEnv } from "./env";

/**
 * State of a run's own chain: `undefined` when the run follows the worker's
 * chain, `null` when its chain can run now, else when it can run again.
 */
export type OwnChainWait = number | null | undefined;

type RunEnv = Record<string, string | undefined>;

/** The composed env, or undefined when an env file is unreadable: the run then fails itself. */
function tryComposeEnv(composeEnv: () => RunEnv): RunEnv | undefined {
  try {
    return composeEnv();
  } catch {
    return undefined;
  }
}

function ownChainWait(composeEnv: () => RunEnv): OwnChainWait {
  const failover = getWorkerFailover();
  if (!failover) return undefined;
  const env = tryComposeEnv(composeEnv);
  const chain = env && runHarnessChain(env);
  if (!chain) return undefined;
  failover.refreshQuotas();
  return failover.manager.usableAtMs(chain);
}

/** {@link OwnChainWait} of a repo run, with the team whose layers it gets. */
export function repoHarnessWait(
  repo: RepoConfig,
  team: TeamConfig | undefined,
  workspaceDir: string,
): OwnChainWait {
  return ownChainWait(() => buildRepoRunEnv(repo, team, workspaceDir));
}

/** Repo and credential team of queued work that names its repo (and maybe a team). */
function queuedWorkTarget(
  config: WorkspaceConfig,
  work: { repo?: string; team?: string },
): { repo: RepoConfig; team: TeamConfig | undefined } | undefined {
  const repo = work.repo ? findRepo(config, work.repo) : undefined;
  if (!repo) return undefined;
  const credentials = resolveCredentialTeam(config, repo.name, work.team);
  return { repo, team: credentials.ok ? credentials.team : undefined };
}

/** {@link repoHarnessWait} for queued work. */
export function queuedHarnessWait(
  config: WorkspaceConfig,
  workspaceDir: string,
  work: { repo?: string; team?: string },
): OwnChainWait {
  const target = queuedWorkTarget(config, work);
  return target && repoHarnessWait(target.repo, target.team, workspaceDir);
}

/** Composed env of queued work, which names the harness chain it runs on. */
export function queuedRunEnv(
  config: WorkspaceConfig,
  workspaceDir: string,
  work: { repo?: string; team?: string },
): RunEnv | undefined {
  const target = queuedWorkTarget(config, work);
  return target && tryComposeEnv(() => buildRepoRunEnv(target.repo, target.team, workspaceDir));
}

/**
 * Polling pause for one task source: resume time only while neither the
 * worker's chain nor any own chain of a repo the source can reach can run.
 */
export function sourceHarnessBlockedUntil(
  config: WorkspaceConfig,
  workspaceDir: string,
  team?: TeamConfig,
): number | undefined {
  let until = harnessChainBlockedUntil();
  if (until === undefined) return undefined;
  const current = team ? (findTeam(config, team.name) ?? team) : undefined;
  for (const repo of config.repos) {
    if (current?.repo && repo.name !== current.repo) continue;
    const wait = repoHarnessWait(repo, current, workspaceDir);
    if (wait === null) return undefined;
    if (wait !== undefined) until = Math.min(until, wait);
  }
  return until;
}

/** Scheduler gate for a workspace automation (a pin keeps its own window). */
export function automationHarnessBlockedUntil(
  config: WorkspaceConfig,
  workspaceDir: string,
  automation: AutomationConfig,
): number | null {
  if (!automation.harness) {
    const onlyRepo = config.repos.length === 1 ? config.repos[0]!.name : undefined;
    const wait = queuedHarnessWait(config, workspaceDir, { repo: automation.repo ?? onlyRepo });
    if (wait !== undefined) return wait;
  }
  return defaultHarnessBlockedUntil(automation);
}

/** Scheduler gate for an estimation sweep, whose team may name its own chain. */
export function estimationHarnessBlockedUntil(
  config: WorkspaceConfig,
  workspaceDir: string,
  estimation: EstimationConfig,
): number | null {
  const team = estimation.team ? findTeam(config, estimation.team) : undefined;
  if (!estimation.harness && team) {
    const wait = ownChainWait(() => buildTeamWorkspaceContextEnv(team, workspaceDir));
    if (wait !== undefined) return wait;
  }
  return defaultHarnessBlockedUntil(estimation);
}
