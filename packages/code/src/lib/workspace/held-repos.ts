/**
 * PR events of a held repository (one that needs a paid license under Free for
 * public repositories).
 */

import type { RelayAcquirerOptions } from "../relay/acquirer";
import { isRepoHeld } from "../worker/repo-access";
import type { WorkspaceConfig } from "./config";
import { repoGitHubSlug } from "./env";

/** Whether the repository behind a GitHub `owner/repo` slug is held. */
export function isSlugHeld(config: WorkspaceConfig, slug: string): boolean {
  const wanted = slug.toLowerCase();
  const repo = config.repos.find(
    (candidate) => repoGitHubSlug(candidate)?.toLowerCase() === wanted,
  );
  return isRepoHeld(repo?.name);
}

/**
 * Drop relayed PR events of held repositories; polling picks the PR up again
 * if its repository becomes eligible.
 */
export function skipHeldRelayEvents(
  config: WorkspaceConfig,
  handlers: RelayAcquirerOptions["handlers"],
): RelayAcquirerOptions["handlers"] {
  const { addressPr, handlePrComment, handlePrReview } = handlers;
  return {
    ...handlers,
    addressPr: async (repo, ...rest) =>
      isSlugHeld(config, repo) ? "skipped" : addressPr(repo, ...rest),
    ...(handlePrComment
      ? {
          handlePrComment: async (repo, ...rest) =>
            isSlugHeld(config, repo) ? "skipped" : handlePrComment(repo, ...rest),
        }
      : {}),
    ...(handlePrReview
      ? {
          handlePrReview: async (repo, ...rest) =>
            isSlugHeld(config, repo) ? "skipped" : handlePrReview(repo, ...rest),
        }
      : {}),
  };
}
