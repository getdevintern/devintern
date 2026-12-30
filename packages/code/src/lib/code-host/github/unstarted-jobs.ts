/** Recognizes GitHub Actions jobs that failed without ever starting. */
import type { UnstartedJobsReader } from "../ci-provider";
import { isFailure, JOBS_PAGE_SIZE } from "./base-branch-ci";
import { bodyParser, checkAnnotationsSchema } from "./response-schemas";
import type { GitHubReviewsClient } from "./reviews";
import type { ActionJob } from "./reviews-types";

type JobsClient = Pick<GitHubReviewsClient, "getWorkflowRunJobs" | "conditionalGet">;

/**
 * GitHub reports runner id 0 for a job it refused to start. A payload without
 * the field proves nothing, so it does not count.
 */
function neverStarted(job: ActionJob): boolean {
  return (job.runner_id === 0 || job.runner_id === null) && !job.steps?.length;
}

/** @param clientFor - Actions client for a repository slug */
export function createUnstartedJobsReader(
  clientFor: (repo: string) => JobsClient,
): UnstartedJobsReader {
  const split = (slug: string): [string, string] => {
    const [owner = "", name = ""] = slug.split("/");
    return [owner, name];
  };
  return {
    async fetchJobIds(repo, workflowRunId) {
      const jobs = await clientFor(repo).getWorkflowRunJobs(...split(repo), workflowRunId);
      // A full page may hide a job that did start.
      if (jobs.length >= JOBS_PAGE_SIZE) return [];
      // Cancelled jobs and jobs waiting for a runner have no failure conclusion.
      const failed = jobs.filter((job) => isFailure(job.conclusion));
      return failed.every(neverStarted) ? failed.map((job) => job.id) : [];
    },
    async fetchReason(repo, jobId) {
      // An Actions job is a check run with the same id.
      const path = `/repos/${repo}/check-runs/${jobId}/annotations`;
      const { data } = await clientFor(repo).conditionalGet(path, ...split(repo));
      const annotations = bodyParser(checkAnnotationsSchema, path)(data);
      return annotations.find((a) => a.annotation_level === "failure" && a.message)?.message;
    },
  };
}
