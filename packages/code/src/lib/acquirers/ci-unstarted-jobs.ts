/**
 * Keeps the agent away from CI failures whose jobs GitHub never started, for
 * example because a payment failed. No code ran, so no code change can help:
 * the PR gets one comment per commit instead of a repair.
 *
 * The handled results are remembered per run attempt and not as an escalated
 * commit, so a re-run on the same commit that really executes and fails is a
 * new result and is repaired as usual.
 */
import type { CiFailure, CiProvider } from "../code-host/ci-provider";
import type { WebhookQueue } from "../state/webhook-queue";
import { postUnstartedJobsEscalation } from "./ci-escalation";

interface CiUnstartedJobsOptions {
  /** Watcher name used as the log prefix. */
  label: string;
  /** `processed_events` source of the watcher's CI results. */
  source: string;
  provider: Pick<CiProvider, "unstartedJobs" | "postComment">;
  queue: Pick<WebhookQueue, "hasProcessed" | "markProcessed">;
  describe: (repo: string, prNumber: number) => string;
}

interface UnstartedSubject {
  repo: string;
  prNumber: number;
  headSha: string;
  /** The failures a repair would be started for. */
  fresh: CiFailure[];
}

const prKey = (repo: string, prNumber: number) => `${repo.toLowerCase()}#${prNumber}`;

export class CiUnstartedJobs {
  /** Per PR: results known to have started, so a held repair does not ask on every poll. */
  private readonly started = new Map<string, Set<string>>();

  constructor(private readonly options: CiUnstartedJobsOptions) {}

  /** Forget changes that are no longer watched. */
  retain(watchedKeys: ReadonlySet<string>): void {
    for (const key of this.started.keys()) if (!watchedKeys.has(key)) this.started.delete(key);
  }

  /**
   * Settle the failures without a repair when none of their failed jobs ever
   * started. False, with nothing changed, when any did or when that is unknown.
   */
  async settles(subject: UnstartedSubject): Promise<boolean> {
    const { repo, prNumber, headSha, fresh } = subject;
    const { label, source, queue, provider } = this.options;
    const jobIds = await this.findUnstarted(subject);
    if (!jobIds) return false;

    const change = this.options.describe(repo, prNumber);
    const failureNames = fresh.map((failure) => failure.name);
    const commentId = `not-started:${repo}#${prNumber}:${headSha}`;
    const alreadyReported = queue.hasProcessed(source, commentId);
    const reasons = alreadyReported ? [] : await this.readReasons(repo, jobIds);
    // Claimed before the comment, so a restart cannot post it twice.
    queue.markProcessed(source, commentId);
    for (const failure of fresh) queue.markProcessed(source, failure.externalId);
    console.log(
      `⏭️  [${label}] ${change} @ ${headSha.slice(0, 7)}: the failed job(s) never started; ` +
        `not repairing: ${failureNames.join(", ")}` +
        (alreadyReported ? " (already reported on this commit)" : ""),
    );
    if (alreadyReported) return true;
    await postUnstartedJobsEscalation({
      source: label,
      change,
      failureNames,
      headSha,
      reasons,
      postComment: (body) => provider.postComment(repo, prNumber, body),
    });
    return true;
  }

  /** One never-started job per failure; null as soon as one failure needs a repair. */
  private async findUnstarted({
    repo,
    prNumber,
    fresh,
  }: UnstartedSubject): Promise<number[] | null> {
    const reader = this.options.provider.unstartedJobs;
    if (!reader || fresh.length === 0) return null;
    const key = prKey(repo, prNumber);
    const started = this.started.get(key) ?? new Set<string>();
    if (fresh.some((f) => f.workflowRunId === undefined || started.has(f.externalId))) return null;
    const jobIds: number[] = [];
    try {
      for (const { workflowRunId, externalId } of fresh) {
        if (workflowRunId === undefined) return null;
        const [jobId] = await reader.fetchJobIds(repo, workflowRunId);
        if (jobId === undefined) {
          this.started.set(key, started.add(externalId));
          return null;
        }
        jobIds.push(jobId);
      }
    } catch (error) {
      console.warn(
        `⚠️  [${this.options.label}] ${this.options.describe(repo, prNumber)}: could not check ` +
          `whether the failed job(s) started: ${(error as Error).message}`,
      );
      return null;
    }
    return jobIds;
  }

  /** The distinct reasons GitHub gives; empty without the optional permission. */
  private async readReasons(repo: string, jobIds: number[]): Promise<string[]> {
    const reasons = new Set<string>();
    try {
      for (const jobId of jobIds) {
        const reason = await this.options.provider.unstartedJobs?.fetchReason(repo, jobId);
        if (reason) reasons.add(reason);
      }
    } catch {
      // Needs the optional permission `Checks: Read`; the comment goes out without it.
    }
    return [...reasons];
  }
}
