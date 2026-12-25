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
  postComment(repo: string, number: number, body: string): Promise<void>;
}
