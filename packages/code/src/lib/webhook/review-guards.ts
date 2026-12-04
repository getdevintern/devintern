import type { GitHubReviewsClient } from "../code-host/github/reviews";
import { AuthorGate, isBotLogin } from "../review/author-gate";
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
  const headRepoName = event.pull_request.head.repo?.full_name;
  if (
    headRepoName !== undefined &&
    headRepoName.toLowerCase() === event.pull_request.base.repo.full_name.toLowerCase()
  ) {
    return false;
  }
  const where = headRepoName ?? "an unavailable fork";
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
 * author); an outsider's text must not reach the agent as instructions. A
 * failed lookup excludes that author's comments instead of failing the run.
 */
export async function keepAuthorizedComments<T extends { id: number; user: { login: string } }>(
  githubClient: GitHubReviewsClient,
  owner: string,
  repo: string,
  prNumber: number,
  comments: T[],
): Promise<T[]> {
  const gate = new AuthorGate(
    (login) => githubClient.userHasPushAccessOrThrow(owner, repo, login),
    `${owner}/${repo}#${prNumber}`,
  );
  const kept: T[] = [];
  for (const comment of comments) {
    if (isBotLogin(comment.user.login) || (await gate.isAuthorized(comment.user.login))) {
      kept.push(comment);
    } else {
      console.log(
        `⛔ Ignoring inline comment ${comment.id} by @${comment.user.login}: no write access`,
      );
    }
  }
  return kept;
}
