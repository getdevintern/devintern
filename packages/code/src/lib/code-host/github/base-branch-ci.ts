/**
 * CI of a pull request's base branch, read from its GitHub Actions runs, so
 * the CI watcher can tell a failure the PR inherited from one it caused.
 */
import type { BaseBranchCi, BaseBranchCiReader, BaseCheck, CiJobLog } from "../ci-provider";
import type { GitHubReviewsClient } from "./reviews";
import type { WorkflowRunSummary } from "./reviews-types";

type ActionsClient = Pick<
  GitHubReviewsClient,
  "getWorkflowRunsForSha" | "getWorkflowRunJobs" | "getJobLogs"
>;

/** Failed jobs compared per run; a run with more is not judged. */
const MAX_FAILED_JOBS = 5;
/** Jobs GitHub returns per page; a full page may hide further failed jobs. */
export const JOBS_PAGE_SIZE = 100;

export const isFailure = (conclusion: string | null) =>
  conclusion === "failure" || conclusion === "timed_out";

/** The latest run of each workflow; cancelled and skipped runs say nothing. */
function latestChecks(runs: WorkflowRunSummary[]): BaseCheck[] {
  const latest = new Map<string, WorkflowRunSummary>();
  for (const run of runs) {
    if (!run.name) continue;
    const seen = latest.get(run.name);
    if (!seen || run.id > seen.id) latest.set(run.name, run);
  }
  return [...latest].flatMap(([name, run]): BaseCheck[] => {
    const check = { name, workflowRunId: run.id, runAttempt: run.run_attempt };
    if (run.status !== "completed") return [{ ...check, state: "pending" }];
    if (run.conclusion === "success") return [{ ...check, state: "success" }];
    return isFailure(run.conclusion) ? [{ ...check, state: "failure" }] : [];
  });
}

/**
 * @param clientFor - Actions client for a repository slug
 * @param fetchBranchHeadSha - Tip of a branch, or null when it cannot be read
 */
export function createBaseBranchCiReader(
  clientFor: (repo: string) => ActionsClient,
  fetchBranchHeadSha: (repo: string, branch: string) => Promise<string | null>,
): BaseBranchCiReader {
  const split = (slug: string): [string, string] => {
    const [owner = "", name = ""] = slug.split("/");
    return [owner, name];
  };
  return {
    async fetchCi(repo, branch): Promise<BaseBranchCi | null> {
      const sha = await fetchBranchHeadSha(repo, branch);
      if (!sha) return null;
      const runs = await clientFor(repo).getWorkflowRunsForSha(...split(repo), sha);
      return { sha, checks: latestChecks(runs) };
    },
    async fetchFailedJobLogs(repo, workflowRunId): Promise<CiJobLog[] | null> {
      const client = clientFor(repo);
      const jobs = await client.getWorkflowRunJobs(...split(repo), workflowRunId);
      const failed = jobs.filter((job) => isFailure(job.conclusion));
      if (jobs.length >= JOBS_PAGE_SIZE || failed.length > MAX_FAILED_JOBS) return null;
      const logs: CiJobLog[] = [];
      for (const job of failed) {
        const log = await client.getJobLogs(...split(repo), job.id);
        if (!log) return null;
        logs.push({ name: job.name, log });
      }
      return logs;
    },
  };
}
