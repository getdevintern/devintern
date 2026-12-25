/**
 * Which code-host project a repository's pull requests land in, and whether
 * the worker notices when they close.
 *
 * `max_open_prs` may only count PRs whose close the worker records, or a
 * merged PR would hold new work forever. GitHub and GitLab closes are recorded
 * by the review pollers, which need credentials and start only when the worker
 * had some at startup; nothing polls Bitbucket.
 */

import {
  parseGitLabHostAliases,
  parseGitRemoteUrl,
  resolveGitLabCodeHostConfig,
} from "../code-host";
import type { CodeHostProvider } from "../code-host";
import { followUpsUseCustomGitHubApp } from "../code-host/github/app-setup";
import { hasGitHubCredential } from "../code-host/github/auth";
import { hasGitHubRelayRouting, loadRelayState } from "../relay/state";
import type { AgentPr } from "../state/worker-state";
import { repoMaxOpenPrs } from "./config-open-pr-limit";
import type { RepoConfig, WorkspaceConfig } from "./config-types";
import { buildFleetEventEnv, parseEnvFile, repoGitHubSlug } from "./env";
import { workspaceEnvPath } from "./paths";
import { AUTOMATIONS_ONLY_REASON, isAutomationsOnly } from "./worker-mode";

type Env = Record<string, string | undefined>;

/** The project a repository's PRs are registered under in `agent_prs`. */
export interface OpenPrTarget {
  provider: CodeHostProvider;
  instanceUrl: string;
  projectPath: string;
}

/** A repository's target, or why its limit is not enforced. */
export type OpenPrScope = { target: OpenPrTarget } | { ignored: string };

/**
 * Resolve a repository's scope from its follow-up environment. Pure.
 *
 * @param env - The repository's `buildFleetEventEnv`
 * @param followUps.customApp - Whether follow-ups use a customer-owned GitHub App
 *   ({@link followUpsUseCustomGitHubApp}); App credentials in `env` do not count.
 *   Named, so it cannot be swapped with the near-opposite `usesHostedApp`
 */
export function resolveOpenPrScope(
  repo: Pick<RepoConfig, "env" | "remote">,
  env: Env,
  followUps: { customApp: boolean },
): OpenPrScope {
  const remote = parseGitRemoteUrl(repo.remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
  if (remote?.provider === "bitbucket") {
    return { ignored: "the worker cannot see Bitbucket pull requests close" };
  }
  if (remote?.provider === "gitlab") {
    if (!resolveGitLabCodeHostConfig(remote.instanceUrl, env).ok) {
      return { ignored: "no GitLab code-host credentials to see merge requests close" };
    }
    const { provider, instanceUrl, projectPath } = remote;
    return { target: { provider, instanceUrl, projectPath } };
  }
  const slug = repoGitHubSlug(repo);
  if (!slug) return { ignored: "unrecognized code host" };
  if (!followUps.customApp && !hasGitHubCredential(env)) {
    return { ignored: "no GitHub credentials to see pull requests close" };
  }
  return {
    target: { provider: "github", instanceUrl: "https://github.com", projectPath: slug },
  };
}

/** Whether the relay delivers this workspace's GitHub events. */
function workspaceUsesHostedApp(workspaceDir: string): boolean {
  const state = loadRelayState(workspaceDir);
  return Boolean((process.env.WORKER_RELAY_URL || state?.relayUrl) && hasGitHubRelayRouting(state));
}

/**
 * {@link resolveOpenPrScope} with the environment read from the workspace.
 *
 * @param workerEnv - Environment of the worker process. The default is what a
 *   worker started now would have, for commands that run outside of it.
 */
export function openPrScope(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  workerEnv: Env = { ...process.env, ...parseEnvFile(workspaceEnvPath(workspaceDir)) },
): OpenPrScope {
  if (isAutomationsOnly(config)) return { ignored: AUTOMATIONS_ONLY_REASON };
  return resolveOpenPrScope(repo, buildFleetEventEnv(config, repo, workspaceDir), {
    customApp: followUpsUseCustomGitHubApp(workerEnv, workspaceUsesHostedApp(workspaceDir)),
  });
}

/** Whether a registered PR belongs to the target project (case-insensitive). */
export function isPrOfTarget(pr: AgentPr, target: OpenPrTarget): boolean {
  return (
    pr.provider === target.provider &&
    pr.projectPath.toLowerCase() === target.projectPath.toLowerCase() &&
    (target.provider === "github" ||
      pr.instanceUrl.toLowerCase() === target.instanceUrl.toLowerCase())
  );
}

/** The limit the running worker enforces on one repository. */
export interface OpenPrRule {
  limit: number;
  target: OpenPrTarget;
}

/**
 * Live lookup of the rule a repository is under, `null` for none. The PR
 * pollers of a code host are created at startup only, so a host without one
 * then stays unlimited until the worker restarts.
 */
export function createOpenPrRules(
  config: WorkspaceConfig,
  workspaceDir: string,
): (repoName: string) => OpenPrRule | null {
  const watched = new Set<CodeHostProvider>();
  for (const repo of config.repos) {
    const scope = openPrScope(config, repo, workspaceDir, process.env);
    if ("target" in scope) watched.add(scope.target.provider);
  }
  const workspaceEnv = { ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir };
  if (
    hasGitHubCredential(workspaceEnv) ||
    followUpsUseCustomGitHubApp(process.env, workspaceUsesHostedApp(workspaceDir))
  ) {
    watched.add("github");
  }
  return (repoName) => {
    const repo = config.repos.find((candidate) => candidate.name === repoName);
    const limit = repo && repoMaxOpenPrs(config, repo);
    if (!repo || !limit) return null;
    const scope = openPrScope(config, repo, workspaceDir, process.env);
    if (!("target" in scope) || !watched.has(scope.target.provider)) return null;
    return { limit, target: scope.target };
  };
}
