/** Options of one repository's fleet mention sweep. */

import type { MentionSweepAcquirer } from "../acquirers/mention-sweep";
import type { WorkspaceConfig } from "./config";
import type { FleetMentionHandler } from "./fleet-events";
import { reviewFeedGitHub } from "./fleet-mention-github";
import { isSlugHeld } from "./held-repos";
import type { openWorkspaceState } from "./state";

type FleetGitHubClient = import("../code-host/github/reviews").GitHubReviewsClient;

/**
 * Sweep options for `slug`, reading GitHub with that repository's credentials.
 *
 * @param slug - `owner/repo`
 */
export function mentionSweepOptions(
  slug: string,
  deps: {
    config: WorkspaceConfig;
    state: ReturnType<typeof openWorkspaceState>;
    gh: (slug: string) => FleetGitHubClient;
    intervalSeconds: number;
    shouldPollFeedback: () => boolean;
    handleMention: FleetMentionHandler;
    collectReviewsSince: typeof import("../acquirers/mention-sweep").collectReviewsSince;
    verbose: boolean | undefined;
  },
): ConstructorParameters<typeof MentionSweepAcquirer>[0] {
  const { config, state, gh, collectReviewsSince } = deps;
  const [repoOwner, repoName] = slug.split("/") as [string, string];
  return {
    repo: slug,
    intervalSeconds: deps.intervalSeconds,
    shouldPollFeedback: deps.shouldPollFeedback,
    isHeld: () => isSlugHeld(config, slug),
    workerState: state.workerState,
    queue: state.queue,
    github: {
      fetchIssueCommentsSince: async (sinceIso) => {
        const result = await gh(slug).conditionalGet<
          Array<{
            id: number;
            body: string | null;
            user: { login: string; type: string };
            created_at: string;
            html_url: string;
            issue_url?: string;
          }>
        >(
          `/repos/${slug}/issues/comments?since=${encodeURIComponent(sinceIso)}&per_page=100&sort=created&direction=asc`,
          repoOwner,
          repoName,
        );
        return result.data ?? [];
      },
      fetchReviewCommentsSince: async (sinceIso) => {
        const result = await gh(slug).conditionalGet<
          Array<{
            id: number;
            body: string | null;
            user: { login: string; type: string };
            created_at: string;
            html_url: string;
            pull_request_url?: string;
          }>
        >(
          `/repos/${slug}/pulls/comments?since=${encodeURIComponent(sinceIso)}&per_page=100&sort=created&direction=asc`,
          repoOwner,
          repoName,
        );
        return result.data ?? [];
      },
      getBotUsername: () => gh(slug).getBotUsername(repoOwner, repoName),
      getPr: async (prNumber) => {
        const pr = await gh(slug).getPullRequest(repoOwner, repoName, prNumber);
        return {
          number: pr.number,
          state: pr.state,
          headRepoFullName: pr.head.repo?.full_name,
          maintainerCanModify: pr.maintainer_can_modify,
        };
      },
      postComment: async (prNumber, body) => {
        await gh(slug).postPullRequestComment(repoOwner, repoName, prNumber, body);
      },
      userHasPushAccess: (login) => gh(slug).userHasPushAccessOrThrow(repoOwner, repoName, login),
      fetchReviewsSince: (sinceIso) =>
        collectReviewsSince(reviewFeedGitHub(gh(slug), slug), sinceIso),
    },
    handleMention: (comment, prNumber, kind) => deps.handleMention(slug, comment, prNumber, kind),
    verbose: deps.verbose,
  };
}
