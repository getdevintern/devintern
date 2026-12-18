/**
 * Signed GitHub review deliveries drive the `webhook serve` review pipeline offline.
 *
 * The built CLI runs `devintern webhook serve` from a seeded checkout against a
 * loopback GitHub REST fake (reached through the fetch redirect preload), a
 * local bare repository, and the deterministic agent. Deliveries are signed
 * with `X-Hub-Signature-256`. A `changes_requested` review that @mentions the
 * bot must fetch the inline comments from GitHub, run the agent once in review
 * mode, fast-forward push the fix, react to the comment, and settle the
 * delivery. Deliveries the product must ignore start no agent run and push
 * nothing. GitHub has no registered-PR table (unlike GitLab MRs): a PR is
 * "known" only if GitHub answers for it, so an unknown PR number fails at the
 * first REST call and never reaches the agent.
 *
 * Unlike `webhook-serve.test.ts`, the review queue is not paused.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  BOT_MENTION,
  GitHubWebhookScenario,
  QUIET_PERIOD_MS,
} from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  BASE_BRANCH,
  agentInvocations,
  commitParents,
  isAncestor,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';

let scenario: GitHubWebhookScenario | undefined;

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  await open?.dispose();
});

async function open(): Promise<GitHubWebhookScenario> {
  scenario = new GitHubWebhookScenario();
  await scenario.open();
  return scenario;
}

const branchHead = (s: GitHubWebhookScenario, branch = AGENT_BRANCH) =>
  revParse(s.standalone.gitBin, s.standalone.remote, branch);

cliTest(
  "signed GitHub review on an agent PR runs address-review, fast-forwards the fix, and settles",
  async () => {
    const s = await open();
    const marker = `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
    const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
    // The delivery carries no marker: the agent can only see it by fetching
    // the review comments from GitHub.
    const comment = s.github.addReviewComment(
      `Please greet the reviewer instead of the world. E2E_REVIEW_GREETING ${marker}`,
      "src/greeting.ts",
      review,
    );
    const headBefore = branchHead(s);
    const baseBefore = branchHead(s, BASE_BRANCH);

    const accepted = await s.deliver(
      "pull_request_review",
      s.reviewPayload({ reviewId: review.id }),
    );
    expect(accepted.status, s.diagnostics()).toBe(200);
    expect(accepted.body.message).toBe("Review processing started");
    expect(accepted.body.eventId).toBeString();

    await s.waitFor("the delivery to settle", () => s.deliverySettled(accepted.deliveryId));

    // The deterministic agent ran once, in review mode, on the fetched comment.
    const invocations = agentInvocations(s.standalone.invocationsPath);
    expect(invocations, s.diagnostics()).toEqual([{ mode: "review", promptMarkers: [marker] }]);

    // A new commit with the review edit fast-forwarded the PR branch.
    const headAfter = branchHead(s);
    expect(headAfter).not.toBe(headBefore);
    expect(commitParents(s.standalone.gitBin, s.standalone.remote, headAfter)).toEqual([
      headBefore,
    ]);
    expect(isAncestor(s.standalone.gitBin, s.standalone.remote, headBefore, headAfter)).toBe(true);
    expect(
      showFile(s.standalone.gitBin, s.standalone.remote, AGENT_BRANCH, "src/greeting.ts"),
    ).toBe(REVIEW_GREETING);
    expect(branchHead(s, BASE_BRANCH)).toBe(baseBefore);
    const pushes = s.pushLines();
    expect(pushes.length).toBeGreaterThan(0);
    for (const push of pushes) {
      expect(push).not.toMatch(/--force|\s-f(\s|$)|\+refs|--force-with-lease/);
    }

    // GitHub acknowledges an addressed comment with a reaction, not a reply.
    expect(s.github.reactions).toEqual([
      { kind: "pulls", commentId: comment.id, content: "hooray" },
    ]);
    expect(s.github.workerReplies()).toEqual([]);
    expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([
      expect.objectContaining({
        method: "POST",
        path: `/repos/${s.github.slug}/pulls/comments/${comment.id}/reactions`,
      }),
    ]);
    expect(s.github.unexpectedRequests).toEqual([]);

    // The queue row was removed on completion and the delivery id is recorded.
    expect(s.queuedEventStatuses()).toEqual([]);

    // The settled delivery is deduplicated: a replay never runs the agent again.
    const requestsBefore = s.github.requests.length;
    const replay = await s.deliver(
      "pull_request_review",
      s.reviewPayload({ reviewId: review.id }),
      accepted.deliveryId,
    );
    expect(replay.status).toBe(200);
    expect(replay.body.message).toBe("Duplicate delivery");
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(agentInvocations(s.standalone.invocationsPath)).toHaveLength(1);
    expect(s.github.requests.length).toBe(requestsBefore);
    expect(branchHead(s)).toBe(headAfter);

    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);

cliTest(
  "GitHub review deliveries that must not run start no agent and push nothing",
  async () => {
    const s = await open();
    const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
    s.github.addReviewComment(
      "Please greet the reviewer. E2E_REVIEW_GREETING E2EPROMPTMARKERNEGATIVE",
      "src/greeting.ts",
      review,
    );
    const headBefore = branchHead(s);
    const baseBefore = branchHead(s, BASE_BRANCH);
    // Server startup looks up the bot name (`GET /user`); count from here.
    const startupRequests = s.github.requests.length;

    // Rejected on the payload alone: 200, no queue row, no GitHub call.
    const skippedOnPayload = [
      {
        name: "bot-authored review",
        delivery: await s.deliver(
          "pull_request_review",
          s.reviewPayload({ reviewerType: "Bot", reviewId: 1 }),
        ),
        message: "Review does not require processing",
      },
      {
        name: "approved review without comments",
        delivery: await s.deliver(
          "pull_request_review",
          s.reviewPayload({ state: "approved", body: "LGTM", reviewId: 2 }),
        ),
        message: "Review does not require processing",
      },
      {
        name: "bot-authored PR comment",
        delivery: await s.deliver(
          "issue_comment",
          s.issueCommentPayload(`${BOT_MENTION} thanks`, { authorType: "Bot" }),
        ),
        message: "Comment does not require processing",
      },
    ];
    for (const { name, delivery, message } of skippedOnPayload) {
      expect(delivery.status, name).toBe(200);
      expect(delivery.body.message, name).toBe(message);
      expect(delivery.body.eventId, name).toBeUndefined();
    }
    expect(s.github.requests.length).toBe(startupRequests);

    // Individual inline-comment events are a no-op: they are batched via the review.
    const inline = await s.deliver("pull_request_review_comment", {
      action: "created",
      comment: { id: 1, body: `${BOT_MENTION} nit` },
    });
    expect(inline.status).toBe(200);
    expect(inline.body.message).toContain("Individual comment events not processed");

    // Queued, then dropped by the @mention gate: a comment that does not mention the bot.
    const noMention = await s.deliver(
      "issue_comment",
      s.issueCommentPayload("Looks fine to me, thanks."),
    );
    expect(noMention.status, s.diagnostics()).toBe(200);
    expect(noMention.body.message).toBe("Comment processing started");

    // A review on a PR number GitHub does not know: the first REST call fails.
    const unknown = await s.deliver(
      "pull_request_review",
      s.reviewPayload({ prNumber: 99, reviewId: 3 }),
    );
    expect(unknown.status, s.diagnostics()).toBe(200);
    expect(unknown.body.message).toBe("Review processing started");

    await s.waitFor(
      "both queued deliveries to settle",
      () => s.deliverySettled(noMention.deliveryId) && s.deliverySettled(unknown.deliveryId),
    );
    await Bun.sleep(QUIET_PERIOD_MS);

    expect(agentInvocations(s.standalone.invocationsPath)).toEqual([]);
    expect(branchHead(s)).toBe(headBefore);
    expect(branchHead(s, BASE_BRANCH)).toBe(baseBefore);
    expect(s.pushLines()).toEqual([]);
    expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(s.github.reactions).toEqual([]);
    expect(s.queuedEventStatuses()).toEqual([]);
    // Only the unknown PR number may have hit a 404.
    expect(s.github.unexpectedRequests.map((r) => r.path)).toEqual([
      `/repos/${s.github.slug}/pulls/99/comments`,
    ]);

    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);
