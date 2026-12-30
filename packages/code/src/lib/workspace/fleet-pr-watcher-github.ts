/**
 * GitHub adapters behind the fleet's PR watchers: the reads of the review
 * poller and the CI provider of the CI-failure watcher.
 */

import type { PolledComment, ReviewPollingGitHub } from "../acquirers/review-polling";
import { OPEN_PR_LIST_PAGE_SIZE } from "../acquirers/team-pr-sweep";
import type { CiProvider } from "../code-host/ci-provider";
import { createBaseBranchCiReader } from "../code-host/github/base-branch-ci";
import { createGitHubCiProvider } from "../code-host/github/ci-provider";
import { isGitHubNotFound } from "../code-host/github/github-errors";
import { rerunFailedWorkflowJobs } from "../code-host/github/rerun-jobs";
import type { WorkflowRunSummary } from "../code-host/github/reviews-types";
import { createUnstartedJobsReader } from "../code-host/github/unstarted-jobs";
import type { ConditionalResult } from "../review/agent-pr-reconciler";
import type { FleetGitHubClientResolver } from "./fleet-github-access";
import { branchHeadShaFetcher, fetchPrReviews } from "./fleet-mention-github";

const ownerOf = (slug: string) => slug.split("/")[0] as string;
const nameOf = (slug: string) => slug.split("/")[1] as string;

/**
 * Conditional GET that reports a 404 as `gone` instead of throwing. Deletion
 * and missing repository access both return 404, so callers preserve the watch
 * until a closed PR state is confirmed.
 */
async function readUnlessMissing<T>(
  gh: FleetGitHubClientResolver,
  repo: string,
  path: string,
  etag: string | undefined,
): Promise<ConditionalResult<T>> {
  try {
    return await gh(repo).conditionalGet<T>(path, ownerOf(repo), nameOf(repo), etag);
  } catch (error) {
    if (isGitHubNotFound(error)) return { data: null, notModified: false, gone: true };
    throw error;
  }
}

/** GitHub reads of the review poller, each with its repository's credentials. */
export function buildReviewPollingGitHub(gh: FleetGitHubClientResolver): ReviewPollingGitHub {
  return {
    fetchPr: (repo, n, etag) => readUnlessMissing(gh, repo, `/repos/${repo}/pulls/${n}`, etag),
    fetchReviews: (repo, n, etag) => fetchPrReviews(gh(repo), repo, n, etag),
    fetchReviewCommentsSince: async (repo, n, sinceIso) => {
      const result = await gh(repo).conditionalGet<PolledComment[]>(
        `/repos/${repo}/pulls/${n}/comments?since=${encodeURIComponent(sinceIso)}&per_page=100`,
        ownerOf(repo),
        nameOf(repo),
      );
      return result.data ?? [];
    },
    // Throwing variant: the poller fails closed and retries next cycle.
    userHasPushAccess: (repo, login) =>
      gh(repo).userHasPushAccessOrThrow(ownerOf(repo), nameOf(repo), login),
    fetchBranchHeadSha: branchHeadShaFetcher(gh, isGitHubNotFound),
    listOpenPullRequests: (repo, etag) =>
      readUnlessMissing(
        gh,
        repo,
        `/repos/${repo}/pulls?state=open&per_page=${OPEN_PR_LIST_PAGE_SIZE}`,
        etag,
      ),
  };
}

/** Build the CI provider used by the fleet's CI-failure watcher. */
export function buildFleetCiProvider(gh: FleetGitHubClientResolver): CiProvider {
  return createGitHubCiProvider({
    fetchPr: (repo, n, etag) => readUnlessMissing(gh, repo, `/repos/${repo}/pulls/${n}`, etag),
    fetchWorkflowRuns: async (repo, sha, etag) => {
      const result = await gh(repo).conditionalGet<{
        workflow_runs: WorkflowRunSummary[];
      }>(
        `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`,
        ownerOf(repo),
        nameOf(repo),
        etag,
      );
      return {
        data: result.data?.workflow_runs ?? null,
        etag: result.etag,
        notModified: result.notModified,
      };
    },
    fetchCommitStatus: (repo, sha, etag) =>
      gh(repo).getCombinedStatus(ownerOf(repo), nameOf(repo), sha, etag),
    fetchFailingJobLogs: async (repo, sha) => {
      const owner = ownerOf(repo);
      const name = nameOf(repo);
      const runs = await gh(repo)
        .getWorkflowRunsForSha(owner, name, sha)
        .catch(() => []);
      const chunks: string[] = [];
      for (const run of runs.slice(0, 3)) {
        const jobs = await gh(repo)
          .getWorkflowRunJobs(owner, name, run.id)
          .catch(() => []);
        for (const job of jobs
          .filter(
            (candidate) =>
              candidate.conclusion === "failure" || candidate.conclusion === "timed_out",
          )
          .slice(0, 5)) {
          const log = await gh(repo)
            .getJobLogs(owner, name, job.id)
            .catch(() => null);
          if (log) chunks.push(`## Job: ${job.name}\n${log}`);
        }
      }
      return chunks.length > 0 ? chunks.join("\n\n") : null;
    },
    rerunFailedJobs: (repo, runId) =>
      rerunFailedWorkflowJobs(gh(repo), ownerOf(repo), nameOf(repo), runId),
    baseBranch: createBaseBranchCiReader(gh, branchHeadShaFetcher(gh, isGitHubNotFound)),
    unstartedJobs: createUnstartedJobsReader(gh),
    postComment: (repo, n, body) =>
      gh(repo).postPullRequestComment(ownerOf(repo), nameOf(repo), n, body),
  });
}
