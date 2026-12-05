/**
 * Which repos can serve as a cross-repo dependency.
 *
 * A dependency in another repo always waits for its PR to merge, so the worker
 * must be able to observe that merge. `createDependencyMergeStateResolver`
 * (fleet-event-acquirers.ts) asks GitHub, and GitLab pollers record merges they
 * see; nothing observes a Bitbucket PR merge, so a dependent in another repo
 * would wait forever. Enqueue and edit refuse such a dependency up front.
 */

import { parseGitRemoteUrl } from "../code-host/provider";
import type { RepoConfig } from "./config-types";
import { repoGitHubSlug } from "./env";

/**
 * Repos whose PR merges the worker cannot observe, keyed by repo name, with
 * the reason a cross-repo dependency on them is refused. Mirrors the merge
 * resolver: a `GITHUB_REPO` override makes a repo observable.
 */
export function mergeUnobservableRepos(config: {
  repos: readonly Pick<RepoConfig, "name" | "env" | "remote">[];
}): Map<string, string> {
  const map = new Map<string, string>();
  for (const repo of config.repos) {
    if (repoGitHubSlug(repo) !== undefined) continue;
    if (parseGitRemoteUrl(repo.remote)?.provider !== "bitbucket") continue;
    map.set(repo.name, "the worker cannot see Bitbucket PRs merge");
  }
  return map;
}
