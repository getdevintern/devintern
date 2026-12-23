import { forkHeadRepoName } from "../review/fork-head";
import type { GitHubReviewsClient } from "../code-host/github/reviews";
import { AuthorGate } from "../review/author-gate";
import { processReviewComment, reviewMentionsBot } from "../code-host/github/webhook";
import { isPublicReposScope } from "../config/license-scope";
import type { RawReviewComment } from "./review-git";
import type { PullRequestReviewEvent } from "../../types/github-webhooks";

/**
 * Fork PRs: the worktree is prepared from a branch of this repository by name,
 * so a fork branch named like an upstream one must never be checked out or
 * pushed here. Explains once on the PR and reports whether the run is refused.
 */
export async function refuseForkReview(
  githubClient: GitHubReviewsClient,
  event: PullRequestReviewEvent,
): Promise<boolean> {
  const [owner, repo] = event.repository.full_name.split("/");
  const prNumber = event.pull_request.number;
  const branch = event.pull_request.head.ref;
  const where = forkHeadRepoName(
    event.pull_request.head.repo,
    event.pull_request.base.repo?.full_name ?? event.repository.full_name,
  );
  if (where === undefined) return false;
  console.warn(
    `⛔ Refusing review on ${owner}/${repo}#${prNumber}: its branch '${branch}' lives in ${where}, ` +
      "not in this repository",
  );
  await githubClient
    .postPullRequestComment(
      owner,
      repo,
      prNumber,
      `DevIntern did not run on this PR: its branch \`${branch}\` lives in ${where}, and the agent ` +
        "only pushes to branches of this repository, never to a branch of the same name here. " +
        "Please apply the change on the fork yourself.",
    )
    .catch(() => {});
  return true;
}

/**
 * Keep only inline comments by authors with write access (one lookup per
 * author); an outsider's text must not reach the agent as instructions. Bots
 * pass only when they are the worker's own bot or allowlisted. A failed lookup
 * throws (see `AuthorLookupError`) so the delivery is retried rather than the
 * run continuing without a maintainer's comments.
 */
export async function keepAuthorizedComments<T extends { id: number; user: { login: string } }>(
  githubClient: GitHubReviewsClient,
  pr: { owner: string; repo: string; prNumber: number },
  comments: T[],
  botNames: string[] = [],
): Promise<T[]> {
  const { owner, repo, prNumber } = pr;
  const gate = new AuthorGate(
    (login) => githubClient.userHasPushAccessOrThrow(owner, repo, login),
    `${owner}/${repo}#${prNumber}`,
    botNames,
  );
  const kept: T[] = [];
  for (const comment of comments) {
    if (await gate.authorizeOrThrow(comment.user.login)) {
      kept.push(comment);
    } else {
      console.log(
        `⛔ Ignoring inline comment ${comment.id} by @${comment.user.login}: no write access`,
      );
    }
  }
  return kept;
}

/**
 * On the `public-repos` scope anyone can comment, so an outsider's inline
 * @mention must not be what starts a run on a writer's unrelated review: the
 * mention has to sit in the review itself or in a writer's comment. Elsewhere
 * the caller's mention check over all comments stands.
 */
export async function mentionedByWriter(
  githubClient: GitHubReviewsClient,
  event: PullRequestReviewEvent,
  options: { comments: RawReviewComment[]; botName?: string; botCandidates: string[] },
): Promise<boolean> {
  if (!isPublicReposScope()) return true;
  const [owner, repo] = event.repository.full_name.split("/");
  const fromWriters = await keepAuthorizedComments(
    githubClient,
    { owner, repo, prNumber: event.pull_request.number },
    options.comments,
    options.botCandidates,
  );
  return reviewMentionsBot(event, fromWriters.map(processReviewComment), options.botName);
}

/** Whether a triggered review must not run: a fork PR, or no mention that counts. */
export async function refuseReview(
  githubClient: GitHubReviewsClient,
  event: PullRequestReviewEvent,
  mention: Parameters<typeof mentionedByWriter>[2],
): Promise<boolean> {
  if (await refuseForkReview(githubClient, event)) return true;
  if (await mentionedByWriter(githubClient, event, mention)) return false;
  console.log("⏭️  Skipping review: no bot mention by a user with write access");
  return true;
}
