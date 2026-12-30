/** Provider-neutral observations. Stream keys are durable cursor suffixes. */
export interface CiConditionalResult<T> {
  data: T | null;
  etag?: string;
  notModified: boolean;
  gone?: boolean;
}
export interface CiChange {
  /**
   * Remote PR state. Optional and untyped on purpose: providers can omit it
   * or report a value this worker does not recognise, and callers must treat
   * that as "unknown", never as "not open".
   */
  state?: unknown;
  /** Host merge flag (GitHub reports merged PRs as `state: "closed"`). */
  merged?: unknown;
  /** Host merge timestamp (ISO string), when the provider reports one. */
  mergedAt?: unknown;
  /** Lines the change adds plus removes, when the host reports it. */
  changedLines?: number;
  headSha?: string;
  /** Branch the change merges into, when the host reports it. */
  baseRef?: string;
  headRepository?: string;
}
export interface CiFailure {
  externalId: string;
  name: string;
  conclusion: string | null;
  detailsUrl?: string;
  /** Workflow run that failed, when its failed jobs can be re-run. */
  workflowRunId?: number;
  /** Which attempt of the workflow run failed; above 1 after a re-run. */
  runAttempt?: number;
}
export type CiAggregateState = "unknown" | "empty" | "pending" | "success" | "failure";
export interface CiObservation {
  state: CiAggregateState;
  failures: CiFailure[];
}
/** Latest result of one check on the tip of a base branch. */
export interface BaseCheck {
  /** Same name as the {@link CiFailure} of that check on a PR. */
  name: string;
  state: "failure" | "pending" | "success";
  workflowRunId: number;
  runAttempt?: number;
}
export interface BaseBranchCi {
  /** Tip of the branch the checks belong to. */
  sha: string;
  /** Checks with a result or a running job; others are left out. */
  checks: BaseCheck[];
}
/** Raw log of one failed job. */
export interface CiJobLog {
  name: string;
  log: string;
}
/** Reads a base branch's CI, to recognize failures a PR inherited from it. */
export interface BaseBranchCiReader {
  /** Null when the branch cannot be read. */
  fetchCi(repo: string, branch: string): Promise<BaseBranchCi | null>;
  /** Logs of every failed job of a run; null unless all of them are readable. */
  fetchFailedJobLogs(repo: string, workflowRunId: number): Promise<CiJobLog[] | null>;
}
/** Recognizes failed jobs that the provider never started, so no code ran. */
export interface UnstartedJobsReader {
  /**
   * Ids of the run's failed jobs when none of them ever started; empty when
   * any did or that cannot be told.
   *
   * @throws When the jobs cannot be read
   */
  fetchJobIds(repo: string, workflowRunId: number): Promise<number[]>;
  /**
   * Why the provider did not start the job, when it says so.
   *
   * @throws When the reason cannot be read, such as without the permission
   */
  fetchReason(repo: string, jobId: number): Promise<string | undefined>;
}
export interface CiProvider {
  fetchChange(repo: string, number: number, etag?: string): Promise<CiConditionalResult<CiChange>>;
  streams: Array<{
    key: string;
    fetch(
      repo: string,
      number: number,
      sha: string,
      etag?: string,
    ): Promise<CiConditionalResult<CiObservation>>;
  }>;
  fetchFailingJobLogs(repo: string, sha: string): Promise<string | null>;
  /** Re-run a workflow run's failed jobs; absent when the provider has no such call. */
  rerunFailedJobs?(repo: string, workflowRunId: number): Promise<void>;
  /** Absent when the provider cannot compare with the base branch (GitLab). */
  baseBranch?: BaseBranchCiReader;
  /** Absent when the provider cannot tell whether a failed job started (GitLab). */
  unstartedJobs?: UnstartedJobsReader;
  postComment(repo: string, number: number, body: string): Promise<void>;
}
