/**
 * `WEBHOOK_VALIDATE_IP` in `webhook serve`, offline.
 *
 * The client address comes from `X-Forwarded-For`, as behind a reverse proxy,
 * or without a header from the loopback socket.
 * Accepted cases use a PR comment that does not mention the bot: it is queued
 * and settles after a few reads, without an agent run.
 */

import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { BOT_MENTION, GitHubWebhookScenario } from "../../helpers/github-webhook-scenario";
import { agentInvocations } from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Documentation range (RFC 5737), never GitHub's. */
const OUTSIDE = { "x-forwarded-for": "203.0.113.9" };
/** The first address after the listed 140.82.112.0/20. */
const JUST_OUTSIDE = { "x-forwarded-for": "140.82.128.0" };
/** The last address of 140.82.112.0/20. */
const INSIDE = { "x-forwarded-for": "140.82.127.255" };

let scenario: GitHubWebhookScenario | undefined;

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  await open?.dispose();
});

async function openScenario(env: Record<string, string>): Promise<GitHubWebhookScenario> {
  const s = (scenario = new GitHubWebhookScenario());
  await s.open({ env });
  return s;
}

function expectNothingRan(s: GitHubWebhookScenario) {
  expect(agentInvocations(s.standalone.invocationsPath), s.diagnostics()).toEqual([]);
  expect(s.pushLines()).toEqual([]);
  expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
  expect(s.github.unexpectedRequests).toEqual([]);
  expect(s.secretsInOutput()).toEqual([]);
}

cliTest(
  "e2e-webhook-github-ip-validation: only signed deliveries from GitHub's ranges are accepted",
  async () => {
    const s = await openScenario({ WEBHOOK_VALIDATE_IP: "true" });
    const comment = s.issueCommentPayload("Nice work, thanks.");
    // This review would start the agent if it were accepted.
    const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
    s.github.addReviewComment("Greet the reviewer. E2E_REVIEW_GREETING", "src/greeting.ts", review);
    const reviewPayload = s.reviewPayload({ reviewId: review.id });
    const requestsBefore = s.github.requests.length;
    const commentId = randomUUID();

    for (const from of [OUTSIDE, JUST_OUTSIDE]) {
      const refused = [
        await s.deliver("pull_request_review", reviewPayload, randomUUID(), from),
        await s.deliver("issue_comment", comment, commentId, from),
      ];
      for (const { status, body } of refused) {
        expect(status, s.diagnostics()).toBe(403);
        expect(body.error).toBe("Request not from GitHub");
      }
      expect(s.server.stdout).toContain(`Request from non-GitHub IP: ${from["x-forwarded-for"]}`);
    }
    const noHeader = await s.deliver("issue_comment", comment, commentId);
    expect(noHeader.status, s.diagnostics()).toBe(403);
    expect(noHeader.body.error).toBe("Request not from GitHub");
    // The log can arrive on the pipe after the response.
    await s.waitFor("the proxy hint", () =>
      s.server.stdout.includes("the proxy must set X-Forwarded-For or X-Real-IP"),
    );
    expect(s.server.stdout).toContain("Request from non-GitHub IP: 127.0.0.1");
    const forged = await s.deliver("issue_comment", comment, commentId, {
      ...INSIDE,
      "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
    });
    expect(forged.status, s.diagnostics()).toBe(401);
    expect(forged.body.error).toBe("Invalid signature");
    expect(s.queuedEventStatuses()).toEqual([]);
    expect(s.github.requests).toHaveLength(requestsBefore);

    // Control: the refused comment, from inside a range. The queue runs one
    // event at a time, so once it settles an earlier queued review would have run.
    const accepted = await s.deliver("issue_comment", comment, commentId, INSIDE);
    expect(accepted.status, s.diagnostics()).toBe(200);
    expect(accepted.body.message).toBe("Comment processing started");
    await s.waitFor("the delivery to settle", () => s.deliverySettled(commentId));
    expect(s.github.requests.length).toBeGreaterThan(requestsBefore);
    expectNothingRan(s);
  },
  120_000,
);

cliTest(
  "e2e-webhook-github-ip-validation: without the setting an outside or missing address is accepted",
  async () => {
    const s = await openScenario({});
    const comment = s.issueCommentPayload("Nice work, thanks.");
    for (const from of [OUTSIDE, {}]) {
      const accepted = await s.deliver("issue_comment", comment, randomUUID(), from);
      expect(accepted.status, s.diagnostics()).toBe(200);
      expect(accepted.body.message).toBe("Comment processing started");
      await s.waitFor("the delivery to settle", () => s.deliverySettled(accepted.deliveryId));
    }
    expectNothingRan(s);
  },
  120_000,
);
