/** Poll only DevIntern-registered GitLab MRs for actionable discussions. */

import { startFirstTickInBackground } from "./background-tick";
import { isTimeoutError } from "./source-request";
import { captureError, isRetryableNetworkError } from "@devintern/utils";
import type { Acquirer } from "../../worker";
import type { TaskExecutionResult } from "./task-polling";
import type { AutomaticResolveResult } from "./review-polling";
import type { AgentPr, WorkerState } from "../state/worker-state";
import type { WebhookQueue } from "../state/webhook-queue";
import type { GitLabPollingSnapshot } from "../code-host/gitlab/reviews";

export interface GitLabPollingClient {
  getPollingSnapshot(project: string | number, iid: number): Promise<GitLabPollingSnapshot>;
  /** `null` means the user is not a member; a failed lookup rejects. */
  getMemberAccessLevelOrThrow(project: string | number, userId: number): Promise<number | null>;
}

export interface GitLabReviewPollingOptions {
  intervalSeconds: number;
  workerState: Pick<WorkerState, "listOpenAgentChangeRequests" | "markAgentChangeRequestClosed">;
  queue: Pick<WebhookQueue, "hasProcessed" | "markProcessed">;
  clientFor: (mr: AgentPr) => GitLabPollingClient | null;
  addressMr: (mr: AgentPr) => Promise<TaskExecutionResult>;
  resolveMr?: (
    mr: AgentPr,
    expected: { headSha: string; baseSha?: string },
  ) => Promise<AutomaticResolveResult>;
  shouldResolve?: () => boolean;
  allowed?: (mr: AgentPr) => boolean;
  reviewerAllowlist?: Iterable<string>;
  now?: () => number;
}

const SOURCE = "gitlab:registered-mr-feedback";
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

interface RetryState {
  attempts: number;
  nextAt: number;
}

/**
 * Short reason for a failed member lookup. Never the error message itself: it
 * can carry the response body.
 */
function lookupFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return "unexpected error";
  const status = /^GitLab API error \((\d{3})\)/.exec(error.message)?.[1];
  if (status) return `HTTP ${status}`;
  if (isTimeoutError(error)) return "request timed out";
  const { code } = error as NodeJS.ErrnoException;
  if (typeof code === "string" && /^\w{1,64}$/.test(code)) return code;
  return isRetryableNetworkError(error) ? "network error" : "unexpected error";
}

/** Registered-MR lifecycle and feedback poller; no project-wide discovery. */
export class GitLabReviewPollingAcquirer implements Acquirer {
  readonly name = "poll:gitlab-reviews";
  private options: GitLabReviewPollingOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private retries = new Map<string, RetryState>();
  private allowlist: Set<string>;

  constructor(options: GitLabReviewPollingOptions) {
    this.options = options;
    this.allowlist = new Set(
      [...(options.reviewerAllowlist ?? [])].map((username) => username.trim().toLowerCase()),
    );
  }

  async start(): Promise<void> {
    if (this.timer) return;
    const watched = this.gitLabMrs();
    console.log(
      `🔎 Polling reviews on ${watched.length} registered GitLab MR(s) every ${this.options.intervalSeconds}s`,
    );
    // Arm the interval first, then run the first tick in the background: the
    // busy guard turns an interval fire during it into a no-op, and a long
    // first tick must not hold later acquirers (see background-tick.ts).
    this.timer = setInterval(() => void this.tick(), this.options.intervalSeconds * 1000);
    startFirstTickInBackground(this.name, () => this.tick());
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  updateInterval(intervalSeconds: number): void {
    this.options.intervalSeconds = intervalSeconds;
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.tick(), intervalSeconds * 1000);
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const mr of this.gitLabMrs()) {
        await this.pollMr(mr);
      }
    } finally {
      this.busy = false;
    }
  }

  /** Promptly reconcile one registered MR after an authenticated relay hint. */
  async reconcile(mr: AgentPr): Promise<void> {
    if (this.busy || !this.gitLabMrs().some((candidate) => this.key(candidate) === this.key(mr))) {
      return;
    }
    this.busy = true;
    try {
      await this.pollMr(mr);
    } finally {
      this.busy = false;
    }
  }

  private gitLabMrs(): AgentPr[] {
    return this.options.workerState
      .listOpenAgentChangeRequests()
      .filter((mr) => mr.provider === "gitlab" && (this.options.allowed?.(mr) ?? true));
  }

  private async pollMr(mr: AgentPr): Promise<void> {
    const key = this.key(mr);
    const retry = this.retries.get(key);
    const now = (this.options.now ?? Date.now)();
    if (retry && now < retry.nextAt) return;

    const client = this.options.clientFor(mr);
    if (!client) return;
    let snapshot: GitLabPollingSnapshot;
    try {
      snapshot = await client.getPollingSnapshot(mr.projectId ?? mr.projectPath, mr.changeNumber);
    } catch (error) {
      this.handlePollError(mr, key, now, error);
      return;
    }

    if (snapshot.state !== "opened") {
      this.options.workerState.markAgentChangeRequestClosed(
        this.identity(mr),
        snapshot.state === "merged" ? "merged" : snapshot.state === "closed" ? "closed" : undefined,
        snapshot.state === "merged"
          ? { mergedAt: snapshot.mergedAt, mergedInto: snapshot.targetBranch || undefined }
          : undefined,
      );
      this.retries.delete(key);
      console.log(
        `🧹 [${this.name}] ${mr.projectPath}!${mr.changeNumber} is ${snapshot.state}; unwatching`,
      );
      return;
    }

    if (await this.maybeSyncConflicts(mr, snapshot, key, now)) return;

    const candidates = await this.collectFeedbackCandidates(mr, snapshot, client);
    if (candidates.length === 0) {
      this.retries.delete(key);
      return;
    }

    console.log(`\n📌 [${this.name}] new review feedback on ${mr.projectPath}!${mr.changeNumber}`);
    const outcome = await this.options.addressMr(mr);
    if (outcome === true) {
      for (const feedback of candidates) {
        this.options.queue.markProcessed(SOURCE, this.eventId(mr, feedback.noteId));
      }
      this.retries.delete(key);
      console.log(`✅ [${this.name}] ${mr.projectPath}!${mr.changeNumber} feedback addressed`);
      return;
    }
    if (outcome === "skipped") {
      this.recordFailure(key, now);
      console.log(
        `⏭️  [${this.name}] ${mr.projectPath}!${mr.changeNumber} skipped; retry scheduled`,
      );
      return;
    }
    this.recordFailure(key, now);
    console.log(
      outcome === "deferred"
        ? `⏳ [${this.name}] ${mr.projectPath}!${mr.changeNumber} deferred; retry scheduled`
        : `⚠️  [${this.name}] ${mr.projectPath}!${mr.changeNumber} feedback run failed; retry scheduled`,
    );
  }

  /** Report a failed poll, unwatching when the MR is no longer accessible. */
  private handlePollError(mr: AgentPr, key: string, now: number, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (/GitLab API error \((403|404)\)/.test(message)) {
      this.options.workerState.markAgentChangeRequestClosed(this.identity(mr));
      console.log(
        `🧹 [${this.name}] ${mr.projectPath}!${mr.changeNumber} is inaccessible; unwatching`,
      );
      return;
    }
    this.recordFailure(key, now);
    captureError(error, {
      acquirer: this.name,
      provider: "gitlab",
      repo: mr.projectPath,
      prNumber: mr.changeNumber,
      stage: "poll-mr",
    });
    console.warn(
      `⚠️  [${this.name}] polling ${mr.projectPath}!${mr.changeNumber} failed: ${message}`,
    );
  }

  /**
   * Sync an MR that is in conflict or behind when resolution is enabled.
   *
   * @returns true when the poll should stop and re-check provider state next tick
   */
  private async maybeSyncConflicts(
    mr: AgentPr,
    snapshot: GitLabPollingSnapshot,
    key: string,
    now: number,
  ): Promise<boolean> {
    const needsSync = snapshot.mergeability === "conflicts" || snapshot.mergeability === "behind";
    if (!this.options.resolveMr || !(this.options.shouldResolve?.() ?? true) || !needsSync) {
      return false;
    }
    const syncRetryKey = `sync:${key}`;
    const syncRetry = this.retries.get(syncRetryKey);
    if (syncRetry && now < syncRetry.nextAt) return true;
    const syncKey = `sync:${key}:${snapshot.baseSha ?? "unknown"}:${snapshot.headSha}`;
    if (this.options.queue.hasProcessed(SOURCE, syncKey)) return false;

    const outcome = await this.options.resolveMr(mr, {
      headSha: snapshot.headSha,
      baseSha: snapshot.baseSha,
    });
    if (outcome.outcome === "failed" || outcome.outcome === "deferred") {
      this.recordFailure(syncRetryKey, now);
    } else {
      this.options.queue.markProcessed(SOURCE, syncKey);
      this.retries.delete(syncRetryKey);
    }
    // Re-fetch provider state on the next tick before considering feedback.
    return true;
  }

  /** Collect unprocessed review notes whose author is an eligible reviewer. */
  private async collectFeedbackCandidates(
    mr: AgentPr,
    snapshot: GitLabPollingSnapshot,
    client: GitLabPollingClient,
  ): Promise<GitLabPollingSnapshot["feedback"]> {
    const candidates: GitLabPollingSnapshot["feedback"] = [];
    const levels = new Map<number, Promise<number | null>>();
    for (const feedback of snapshot.feedback) {
      if (new Date(feedback.createdAt).getTime() < mr.createdAt) continue;
      if (this.allowlist.size > 0 && !this.allowlist.has(feedback.author.username.toLowerCase())) {
        continue;
      }
      if (this.options.queue.hasProcessed(SOURCE, this.eventId(mr, feedback.noteId))) continue;
      // Developer-or-higher only; a note whose author lookup failed is skipped
      // and evaluated again next cycle. One lookup per author per MR per cycle.
      let pending = levels.get(feedback.author.id);
      if (!pending) {
        pending = client.getMemberAccessLevelOrThrow(
          mr.projectId ?? mr.projectPath,
          feedback.author.id,
        );
        levels.set(feedback.author.id, pending);
      }
      let accessLevel: number | null;
      try {
        accessLevel = await pending;
      } catch (error) {
        console.warn(
          `⚠️  [${this.name}] could not check access for @${feedback.author.username} on ` +
            `${mr.projectPath}!${mr.changeNumber} (${lookupFailureReason(error)}); ` +
            "not starting a run for their note, will try again on the next poll",
        );
        continue;
      }
      if (accessLevel === null || accessLevel < 30) {
        console.log(
          `⛔ [${this.name}] ignoring note by @${feedback.author.username} on ` +
            `${mr.projectPath}!${mr.changeNumber}: not a Developer-or-higher member`,
        );
        continue;
      }
      candidates.push(feedback);
    }
    return candidates;
  }

  private recordFailure(key: string, now: number): void {
    const attempts = (this.retries.get(key)?.attempts ?? 0) + 1;
    this.retries.set(key, {
      attempts,
      nextAt: now + Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS),
    });
  }

  private key(mr: AgentPr): string {
    return `${mr.instanceUrl}:${mr.projectId ?? mr.projectPath}!${mr.changeNumber}`;
  }

  private eventId(mr: AgentPr, noteId: number): string {
    return `${this.key(mr)}:note:${noteId}`;
  }

  private identity(mr: AgentPr) {
    return {
      provider: mr.provider,
      instanceUrl: mr.instanceUrl,
      projectId: mr.projectId,
      projectPath: mr.projectPath,
      number: mr.changeNumber,
      webUrl: mr.webUrl,
    };
  }
}
