/** The production {@link AutoMergeGitHub}: one pull request through the GitHub client. */

import {
  checkRollupForRef,
  listCheckRunsForRef,
  listLatestCommitStatuses,
} from "../code-host/github/commit-checks";
import { pullRequestReviewDecision } from "../code-host/github/review-decision";
import { GitHubReviewsClient } from "../code-host/github/reviews";
import { AUTO_MERGE_COMMENT_MARKER } from "./auto-merge-comment";
import type { AutoMergeGitHub } from "./auto-merge-types";
import { ciChecksFromRollup, normalizeCiChecks } from "./ci-checks";

/** A GitHub API 403: the credential lacks a permission. */
function isForbidden(error: Error): boolean {
  return error.message.startsWith("GitHub API error (403)");
}

export function defaultGitHub(owner: string, repo: string, prNumber: number): AutoMergeGitHub {
  const client = new GitHubReviewsClient();
  return {
    getPullRequest: () => client.getPullRequest(owner, repo, prNumber),
    listFiles: () => client.listPullRequestFiles(owner, repo, prNumber),
    listReviews: () => client.listPullRequestReviews(owner, repo, prNumber),
    getReviewDecision: () => pullRequestReviewDecision(client, owner, repo, prNumber),
    getDiff: () => client.getPullRequestDiff(owner, repo, prNumber),
    listCiChecks: async (sha) => {
      const [runs, statuses] = await Promise.all([
        listCheckRunsForRef(client, owner, repo, sha).catch((error: Error) => {
          // Fine-grained tokens cannot be granted Checks; fall back below.
          if (isForbidden(error)) return null;
          throw error;
        }),
        listLatestCommitStatuses(client, owner, repo, sha),
      ]);
      if ((runs && !runs.complete) || !statuses.complete) {
        throw new Error("GitHub returned only part of the commit's checks");
      }
      if (runs) return normalizeCiChecks(runs.checkRuns, statuses.statuses);
      const rollup = await checkRollupForRef(client, owner, repo, sha);
      return ciChecksFromRollup(normalizeCiChecks([], statuses.statuses), rollup);
    },
    merge: (sha, method) => client.mergePullRequest(owner, repo, prNumber, { sha, method }),
    upsertStatusComment: (body) =>
      client.upsertMarkedIssueComment(owner, repo, prNumber, AUTO_MERGE_COMMENT_MARKER, body),
    addLabel: (label) => client.addIssueLabels(owner, repo, prNumber, [label]),
    removeLabel: (label) => client.removeIssueLabel(owner, repo, prNumber, label),
  };
}
