/** What the workspace allows a plan to do, read once per propose/enqueue call. */

import { loadWorkspaceConfig } from "../workspace/config";
import { mergeUnobservableRepos } from "../workspace/dependency-hosts";
import { repoGitHubSlug } from "../workspace/env";
import { workspaceConfigPath } from "../workspace/paths";
import { injectedDependenciesUnsupported } from "../workspace/worker-mode";

/** The workspace facts plan validation and enqueue check against. */
export interface PlanPolicy {
  /** Registered `[[repos]]` names. */
  repos: readonly string[];
  /** Repos whose stacked PRs the worker maintains (a GitHub remote). */
  stackMaintained: ReadonlySet<string>;
  /** Why dependencies are refused in this workspace, if they are. */
  dependenciesUnsupported?: string;
  /** Repo → why its PR merges cannot be observed. */
  mergeUnobservable: ReadonlyMap<string, string>;
}

/**
 * Read the workspace policy.
 *
 * @throws when `workspace.toml` is missing or invalid
 */
export function loadPlanPolicy(workspaceDir: string): PlanPolicy {
  const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  const unsupported = injectedDependenciesUnsupported(config);
  return {
    repos: config.repos.map((repo) => repo.name),
    stackMaintained: new Set(
      config.repos.filter((repo) => repoGitHubSlug(repo) !== undefined).map((repo) => repo.name),
    ),
    ...(unsupported !== undefined ? { dependenciesUnsupported: unsupported } : {}),
    mergeUnobservable: mergeUnobservableRepos(config),
  };
}
