/**
 * Workspace-level helpers for `sync_team_prs` (team-PR base sync).
 *
 * Opting a repo in extends the review poller's automatic base sync from the
 * agent's own PRs to teammates' open PRs. Conflict resolution on those
 * branches hands someone else's code to the coding agent, so the feature is
 * gated on an explicit agent sandbox in each opted-in repo's *effective*
 * environment — the same layering (`buildRepoEnv`: process env → workspace
 * `.env` → repo `env_file` → inline `[repos.env]`) the fleet resolver
 * subprocess actually runs with.
 */

import { getSandboxProvider } from "@devintern/agent-harness";

import type { WorkspaceConfig } from "./config";
import { buildRepoEnv, gitHubSlugFromRemote } from "./env";

/**
 * GitHub slugs (`owner/repo`) of repos opted into team-PR base sync, resolved
 * the same way `fleetGitHubSlugs` resolves the fleet's GitHub repos. Read
 * from the live config on every call so reloads apply.
 */
export function teamPrSyncSlugs(config: WorkspaceConfig): string[] {
  return optedInSlugs(config, (repo) => repo.syncTeamPrs === true);
}

/**
 * GitHub slugs of repos opted into auto-merging teammates' PRs
 * (`auto_merge_team_prs`). Read from the live config on every call so
 * reloads apply.
 */
export function teamAutoMergeSlugs(config: WorkspaceConfig): string[] {
  return optedInSlugs(config, (repo) => repo.autoMergeTeamPrs === true);
}

function optedInSlugs(
  config: WorkspaceConfig,
  optedIn: (repo: WorkspaceConfig["repos"][number]) => boolean,
): string[] {
  const slugs = config.repos
    .filter(optedIn)
    .map((repo) => repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote))
    .filter((slug): slug is string => Boolean(slug));
  return [...new Set(slugs)];
}

/**
 * Whether a repo hands teammates' code to the coding agent: `sync_team_prs`
 * (conflict resolution on their branches), or `auto_merge_team_prs` while
 * auto-merge and its agent review are on (the review checks out the PR
 * branch and runs the agent there).
 */
function handsTeamCodeToAgent(
  config: WorkspaceConfig,
  repo: WorkspaceConfig["repos"][number],
): boolean {
  if (repo.syncTeamPrs === true) return true;
  const { autoMerge } = config.workspace;
  return repo.autoMergeTeamPrs === true && autoMerge.enabled && autoMerge.review;
}

/**
 * Repos that hand teammates' code to the agent (`handsTeamCodeToAgent`)
 * whose effective `AGENT_SANDBOX` would run the agent unsandboxed.
 *
 * Only an explicit, registered provider (`native`, `nono`, `docker`, `container`, …)
 * counts. Unset and `none` are refused, and so is `auto`: it degrades to
 * running unsandboxed (with only a warning) when no detected provider
 * supports the harness, which cannot be decided reliably ahead of the run
 * (provider availability and the harness can change between startup and a
 * resolver run, and the reload validator is synchronous).
 *
 * @returns One `"<repo> (AGENT_SANDBOX=<value>)"` entry per offending repo.
 */
export function teamPrSyncSandboxProblems(
  config: WorkspaceConfig,
  workspaceDir?: string,
): string[] {
  const problems: string[] = [];
  for (const repo of config.repos) {
    if (!handsTeamCodeToAgent(config, repo)) continue;
    const value = buildRepoEnv(repo, workspaceDir).AGENT_SANDBOX?.trim() ?? "";
    if (value && value !== "none" && value !== "auto" && getSandboxProvider(value)) continue;
    problems.push(`${repo.name} (AGENT_SANDBOX=${value || "<unset>"})`);
  }
  return problems;
}

/**
 * Why a configuration that enables `sync_team_prs`, or `auto_merge_team_prs`
 * with the agent review on, cannot run: no explicit agent sandbox. Null when
 * every such repo has one.
 */
export function teamPrSyncSandboxError(
  config: WorkspaceConfig,
  workspaceDir?: string,
): string | null {
  const problems = teamPrSyncSandboxProblems(config, workspaceDir);
  if (problems.length === 0) return null;
  return (
    "sync_team_prs and auto_merge_team_prs (with auto_merge_review on) require an explicit " +
    "agent sandbox provider (AGENT_SANDBOX=native, nono, docker, or container; `auto` and `none` are " +
    "refused) because base-syncing or reviewing teammates' PRs hands their code to the " +
    "coding agent. Set AGENT_SANDBOX in the workspace .env, the repo's env_file, or " +
    "[repos.env] (see `devintern sandbox`), or remove sync_team_prs / auto_merge_team_prs " +
    "from: " +
    problems.join(", ")
  );
}

/**
 * Refuse a configuration {@link teamPrSyncSandboxError} reports. Used at
 * worker startup and as part of live-reload validation.
 *
 * @throws Listing every offending repo and its effective `AGENT_SANDBOX`.
 */
export function assertTeamPrSyncSandbox(config: WorkspaceConfig, workspaceDir?: string): void {
  const error = teamPrSyncSandboxError(config, workspaceDir);
  if (error !== null) throw new Error(error);
}
