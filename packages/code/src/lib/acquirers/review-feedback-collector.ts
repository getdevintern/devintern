/**
 * Finds review feedback on a watched PR that should start an address-review
 * run: new `changes_requested` reviews and new inline comments by people with
 * write access.
 *
 * The {@link import("./review-polling").ReviewPollingAcquirer} owns one
 * {@link ReviewFeedbackCollector} and decides when to poll and what to run.
 * This module owns the review/comment cursors and the `processed_events`
 * dedupe; neither moves past a trigger whose author could not be checked, so
 * the next cycle evaluates it again.
 */

import type { ConditionalResult } from "../review/agent-pr-reconciler";
import { AuthorGate, isBotLogin } from "../review/author-gate";
import { isBotAuthored } from "../review/mention-trigger";
import type { WebhookQueue } from "../state/webhook-queue";
import type { WorkerState } from "../state/worker-state";

/** Dedupe source for review/comment ids. */
const SOURCE = "github:reviews";

export interface PolledReview {
  id: number;
  state: string;
  user: { login: string; type: string };
}

export interface PolledComment {
  id: number;
  body?: string | null;
  user: { login: string; type: string };
  created_at: string;
}

/** GitHub reads feedback collection needs (a subset of the poller's client). */
export interface ReviewFeedbackGitHub {
  fetchReviews(
    repo: string,
    prNumber: number,
    etag?: string,
  ): Promise<ConditionalResult<PolledReview[]>>;
  fetchReviewCommentsSince(
    repo: string,
    prNumber: number,
    sinceIso: string,
  ): Promise<PolledComment[]>;
  /**
   * Whether `login` has write, maintain, or admin permission on the repo.
   * Must throw on API failure (never report an error as a denial or a grant):
   * the poller fails closed and re-evaluates the trigger on the next cycle.
   */
  userHasPushAccess(repo: string, login: string): Promise<boolean>;
}

/** Poller services feedback collection reads; the poller passes its own options. */
interface ReviewFeedbackSource {
  workerState: Pick<WorkerState, "getCursor" | "setCursor">;
  queue: Pick<WebhookQueue, "hasProcessed" | "markProcessed">;
  github: ReviewFeedbackGitHub;
}

export class ReviewFeedbackCollector {
  constructor(
    private readonly logName: string,
    private readonly options: ReviewFeedbackSource,
  ) {}

  /** Author gate for one PR and cycle: one permission lookup per distinct author. */
  gateFor(repo: string, prNumber: number): AuthorGate {
    return new AuthorGate(
      (login) => this.options.github.userHasPushAccess(repo, login),
      `${repo}#${prNumber}`,
    );
  }

  /**
   * Gate one trigger author. Outsiders are logged and ignored (no comment or
   * reaction); a failed lookup leaves the trigger unprocessed so the next
   * cycle evaluates it again.
   *
   * @returns `"authorized"`, `"denied"` (mark processed), or `"unknown"` (retry)
   */
  private async gateTrigger(
    gate: AuthorGate,
    repo: string,
    prNumber: number,
    login: string,
    what: string,
  ): Promise<"authorized" | "denied" | "unknown"> {
    const verdict = await gate.verdict(login);
    if (verdict === "denied") {
      console.log(
        `⛔ [${this.logName}] ignoring ${what} on ${repo}#${prNumber} by @${login}: ` +
          "no write access to the repository",
      );
    } else if (verdict === "unknown") {
      console.warn(
        `⚠️  [${this.logName}] ${what} on ${repo}#${prNumber} by @${login} not evaluated: ` +
          "permission lookup failed; will retry next cycle",
      );
    }
    return verdict;
  }

  /** Mark unprocessed `changes_requested` reviews by authorized humans as actionable. */
  async collectReviews(repo: string, prNumber: number, gate: AuthorGate): Promise<boolean> {
    const { workerState, queue, github } = this.options;
    const reviewsSource = `github:reviews:${repo}#${prNumber}`;
    const reviewsCursor = workerState.getCursor(reviewsSource);
    const reviewsResult = await github.fetchReviews(repo, prNumber, reviewsCursor?.etag);
    let actionable = false;
    if (!reviewsResult.notModified && reviewsResult.data) {
      let lookupFailed = false;
      for (const review of reviewsResult.data) {
        if (
          review.state.toLowerCase() !== "changes_requested" ||
          review.user.type === "Bot" ||
          isBotLogin(review.user.login)
        ) {
          continue;
        }
        const externalId = `review:${repo}#${prNumber}:${review.id}`;
        if (queue.hasProcessed(SOURCE, externalId)) {
          continue;
        }
        const verdict = await this.gateTrigger(
          gate,
          repo,
          prNumber,
          review.user.login,
          "changes-requested review",
        );
        if (verdict === "unknown") {
          lookupFailed = true;
          continue;
        }
        queue.markProcessed(SOURCE, externalId);
        if (verdict === "authorized") actionable = true;
      }
      // Keep the old ETag after a failed lookup: the next poll must return the
      // review list again instead of a 304 that would hide the trigger.
      if (reviewsResult.etag && !lookupFailed) {
        workerState.setCursor(reviewsSource, "reviews", reviewsResult.etag);
      }
    }
    return actionable;
  }

  /** Mark unprocessed non-bot inline comments as actionable and advance the cursor. */
  async collectComments(
    repo: string,
    prNumber: number,
    watchedSinceMs: number,
    gate: AuthorGate,
  ): Promise<boolean> {
    const { workerState, queue, github } = this.options;
    const commentsSource = `github:prcomments:${repo}#${prNumber}`;
    const commentsCursor = workerState.getCursor(commentsSource);
    const sinceIso = commentsCursor?.cursorValue ?? new Date(watchedSinceMs).toISOString();
    const comments = await github.fetchReviewCommentsSince(repo, prNumber, sinceIso);
    let maxCreatedAt = sinceIso;
    let actionable = false;
    let lookupFailed = false;
    for (const comment of comments) {
      if (comment.created_at > maxCreatedAt) {
        maxCreatedAt = comment.created_at;
      }
      // Covers the worker's own replies, which a user token posts as a person.
      if (isBotAuthored(comment)) {
        continue;
      }
      const externalId = `comment:${repo}#${prNumber}:${comment.id}`;
      if (queue.hasProcessed(SOURCE, externalId)) {
        continue;
      }
      const verdict = await this.gateTrigger(
        gate,
        repo,
        prNumber,
        comment.user.login,
        "inline review comment",
      );
      if (verdict === "unknown") {
        lookupFailed = true;
        continue;
      }
      queue.markProcessed(SOURCE, externalId);
      if (verdict === "authorized") actionable = true;
    }
    // Do not move the cursor past a comment whose author could not be checked.
    if (maxCreatedAt !== sinceIso && !lookupFailed) {
      workerState.setCursor(commentsSource, maxCreatedAt);
    }
    return actionable;
  }
}
