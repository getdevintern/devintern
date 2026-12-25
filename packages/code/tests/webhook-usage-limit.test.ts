/**
 * How `webhook serve` reports usage limits from its direct GitHub path: the
 * limit's source must reach the failover controller, which trusts a structured
 * limit's reset time at once and only briefly holds a harness for a text one.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { UsageLimitError } from "@devintern/agent-harness";
import type { UsageLimitSource } from "@devintern/agent-harness";

import { GitHubReviewsClient } from "../src/lib/code-host/github/reviews";
import {
  processIssueCommentWithPersistence,
  processReviewWithPersistence,
} from "../src/lib/webhook/review-pipeline";
import { reviewQueue, runtime } from "../src/lib/webhook/runtime";
import { WorkerFailover } from "../src/lib/worker/failover";
import type {
  IssueCommentEvent,
  PullRequestReviewEvent,
  WebhookServerConfig,
} from "../src/types/github-webhooks";

const MINUTE = 60_000;
const NOW = Date.parse("2026-01-01T00:00:00Z");
const config = { autoReview: false, debug: false } as WebhookServerConfig;
const repository = { full_name: "acme/widgets" };
const user = { login: "dev", type: "User" };

const reviewEvent = {
  action: "submitted",
  review: { id: 1, body: "@devintern fix", state: "changes_requested", user },
  pull_request: { number: 7, state: "open", head: { ref: "feature/x" }, base: { ref: "main" } },
  repository,
} as unknown as PullRequestReviewEvent;
const commentEvent = {
  action: "created",
  comment: { id: 2, body: "@devintern fix", user },
  issue: { number: 7, state: "open", pull_request: {}, user },
  repository,
} as unknown as IssueCommentEvent;

describe("usage limits in the direct GitHub webhook path", () => {
  const spies: { mockRestore: () => void }[] = [];
  let failover: WorkerFailover;

  beforeEach(() => {
    failover = new WorkerFailover({
      checkInstalled: false,
      raw: "claude-code,codex",
      log: () => {},
      now: () => NOW,
    });
    runtime.failover = failover;
    // Keeps the requeued event from running.
    reviewQueue.pause();
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    reviewQueue.clear();
    reviewQueue.start();
    failover.stop();
    runtime.failover = null;
  });

  const cases: { source: UsageLimitSource; minutes: number }[] = [
    { source: "event", minutes: 60 },
    { source: "text", minutes: 10 },
  ];

  test.each(cases)("a review's $source limit opens a $minutes-minute window", async (limit) => {
    spies.push(
      spyOn(GitHubReviewsClient.prototype, "getPullRequestReviewComments").mockRejectedValue(
        new UsageLimitError("in 1 hour", undefined, limit.source),
      ),
    );

    await processReviewWithPersistence(undefined, reviewEvent, config);

    expect(failover.manager.windows()).toEqual({ "claude-code": NOW + limit.minutes * MINUTE });
    expect(failover.activeName).toBe("codex");
    expect(reviewQueue.size).toBe(1);
  });

  test.each(cases)("a comment's $source limit opens a $minutes-minute window", async (limit) => {
    spies.push(
      spyOn(GitHubReviewsClient.prototype, "getPullRequest").mockRejectedValue(
        new UsageLimitError("in 1 hour", undefined, limit.source),
      ),
    );

    await processIssueCommentWithPersistence(undefined, commentEvent, config);

    expect(failover.manager.windows()).toEqual({ "claude-code": NOW + limit.minutes * MINUTE });
    expect(failover.activeName).toBe("codex");
    expect(reviewQueue.size).toBe(1);
  });
});
