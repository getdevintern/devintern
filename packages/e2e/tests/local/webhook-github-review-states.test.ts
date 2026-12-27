/**
 * Signed `pull_request_review` deliveries whose review or pull request state
 * decides that no agent may run, against the built CLI's `webhook serve` (see
 * `helpers/github-webhook-scenario.ts`).
 *
 * A dismissed review and a review on a closed or merged PR are refused on the
 * payload; a comment review without a mention is queued and dropped by the
 * mention gate. A review that mentions the bot on a closed or merged PR gets
 * the same single reply as a comment. Each test ends with a review that does
 * run on the same server. The server handles reviews one at a time, so by then
 * any earlier delivery that started a run would have been recorded.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  BOT_MENTION,
  GitHubWebhookScenario,
  QUIET_PERIOD_MS,
} from "../../helpers/github-webhook-scenario";
import type { GitHubReviewPayloadOptions } from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  BASE_BRANCH,
  agentInvocations,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

const CLOSED_MARKER = "<!-- devintern:closed-pr-mention -->";
const SKIPPED = "Review does not require processing";
const STARTED = "Review processing started";

let scenario: GitHubWebhookScenario | undefined;

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  await open?.dispose();
});

async function open() {
  const s = (scenario = new GitHubWebhookScenario());
  await s.open({ recordEgress: true });
  const { gitBin, remote, invocationsPath } = s.standalone;
  const head = () => revParse(gitBin, remote, AGENT_BRANCH);
  const base = () => revParse(gitBin, remote, BASE_BRANCH);
  const before = { head: head(), base: base() };
  const writes = () =>
    s.github.requests.filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`);

  return {
    s,
    writes,
    expectNoRun(label: string): void {
      expect(agentInvocations(invocationsPath), `${label}\n${s.diagnostics()}`).toEqual([]);
      expect(s.pushLines(), label).toEqual([]);
      expect(head(), label).toBe(before.head);
      expect(s.github.reactions, label).toEqual([]);
    },
    /** Positive control: a comment review that mentions the bot on the open PR runs once. */
    async expectMentionRuns(): Promise<void> {
      s.github.pullState = "open";
      const marker = `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
      const body = `${BOT_MENTION} please greet the reviewer. E2E_REVIEW_GREETING ${marker}`;
      const delivery = await s.deliver(
        "pull_request_review",
        s.reviewPayload({ state: "commented", body, reviewId: 900 }),
      );
      expect(delivery.body.message, s.diagnostics()).toBe(STARTED);
      await s.waitFor("the control to settle", () => s.deliverySettled(delivery.deliveryId));

      expect(agentInvocations(invocationsPath), s.diagnostics()).toEqual([
        { mode: "review", promptMarkers: [marker] },
      ]);
      expect(s.runs().map((r) => r.status)).toEqual(["succeeded"]);
      expect(s.pushLines()).toHaveLength(1);
      expect(commitParents(gitBin, remote, head())).toEqual([before.head]);
      expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, reviewer!";\n',
      );
      expect(base()).toBe(before.base);
      expect(s.queuedEventStatuses()).toEqual([]);
      expect(s.github.unexpectedRequests).toEqual([]);
      expect(s.egress()).toEqual([]);
      expect(s.secretsInOutput()).toEqual([]);
    },
  };
}

/** Reviews that must be accepted without a run, a push or any GitHub write. */
const SKIPS: Array<{
  name: string;
  review: GitHubReviewPayloadOptions;
  message: typeof SKIPPED | typeof STARTED;
  /** What the server logs when it drops the review. */
  log: string;
}> = [
  {
    name: "a comment review without a mention",
    review: { state: "commented", body: "Looks fine overall, one remark inline." },
    message: STARTED,
    log: `No ${BOT_MENTION} mention found in review`,
  },
  {
    // It mentions the bot, so only its state can stop it.
    name: "a dismissed review",
    review: { state: "dismissed", body: `${BOT_MENTION} please address the inline comment` },
    message: SKIPPED,
    log: 'state is "dismissed"',
  },
  ...(["closed", "merged"] as const).flatMap((pullState) => [
    {
      name: `a changes_requested review on a ${pullState} PR`,
      review: { pullState, body: "Please address the inline comment" },
      message: SKIPPED,
      log: "PR is closed (not open)",
    } as const,
    {
      // Any `@` gets it past the payload check; nobody asked the bot, so no reply.
      name: `a changes_requested review for somebody else on a ${pullState} PR`,
      review: { pullState, body: "@e2e-teammate please address the inline comment" },
      message: STARTED,
      log: `PR is ${pullState} (not open)`,
    } as const,
  ]),
];

cliTest(
  "GitHub reviews skipped for their state or a missing mention start no agent and write nothing",
  async () => {
    const { s, writes, expectNoRun, expectMentionRuns } = await open();
    const comment = s.github.addReviewComment(
      "Please greet the reviewer. E2E_REVIEW_GREETING",
      "src/greeting.ts",
      s.github.addReview("CHANGES_REQUESTED", "Please address the inline comment"),
    );

    for (const [index, { name, review, message, log }] of SKIPS.entries()) {
      s.github.pullState = review.pullState ?? "open";
      const requestsBefore = s.github.requests.length;
      const outputBefore = s.server.stdout.length;
      const delivery = await s.deliver(
        "pull_request_review",
        s.reviewPayload({ ...review, reviewId: index + 1 }),
      );
      expect(delivery.status, name).toBe(200);
      expect(delivery.body.message, name).toBe(message);
      await s.waitFor(`the skip of ${name} to be logged`, () =>
        s.server.stdout.slice(outputBefore).includes(log),
      );
      if (message === STARTED) {
        await s.waitFor(`${name} to settle`, () => s.deliverySettled(delivery.deliveryId));
      } else {
        // Refused on the payload: never queued, and GitHub is not asked.
        expect(delivery.body.eventId, name).toBeUndefined();
        expect(s.github.requests.length, name).toBe(requestsBefore);
      }
      expectNoRun(name);
      expect(writes(), name).toEqual([]);
    }

    await expectMentionRuns();
    // The run's own reaction is the only thing ever written to GitHub.
    expect(s.github.reactions).toEqual([
      { kind: "pulls", commentId: comment.id, content: "hooray" },
    ]);
    expect(writes()).toHaveLength(1);
  },
  180_000,
);

cliTest(
  "a GitHub review that mentions the bot on a merged or closed PR gets a comment's reply once",
  async () => {
    const { s, writes, expectNoRun, expectMentionRuns } = await open();
    const body = `${BOT_MENTION} please greet the reviewer`;

    for (const [pullState, state] of [
      ["merged", "changes_requested"],
      ["closed", "commented"],
    ] as const) {
      s.github.pullState = pullState;
      const repliesBefore = s.github.comments.length;
      const replies = () => s.github.comments.slice(repliesBefore).map((c) => c.body);

      const payload = s.reviewPayload({ state, body, pullState });
      const review = await s.deliver("pull_request_review", payload);
      expect(review.status, s.diagnostics()).toBe(200);
      expect(review.body.message).toBe(STARTED);
      await s.waitFor("the review to settle", () => s.deliverySettled(review.deliveryId));
      expect(replies(), s.diagnostics()).toHaveLength(1);
      expect(replies()[0]).toContain(`This PR is already ${pullState}`);
      expect(replies()[0]).toContain(CLOSED_MARKER);

      const requestsBefore = s.github.requests.length;
      const replay = await s.deliver("pull_request_review", payload, review.deliveryId);
      expect(replay.status).toBe(200);
      expect(replay.body.message).toBe("Duplicate delivery");
      await Bun.sleep(QUIET_PERIOD_MS);
      expect(s.github.requests.length).toBe(requestsBefore);

      // The same mention as a PR comment is answered with the same text.
      const commentPayload = s.issueCommentPayload(body);
      (commentPayload.issue as { state: string }).state = "closed";
      const comment = await s.deliver("issue_comment", commentPayload);
      await s.waitFor("the comment to settle", () => s.deliverySettled(comment.deliveryId));
      expect(replies(), s.diagnostics()).toHaveLength(2);
      expect(replies()[1]).toBe(replies()[0]!);
      expectNoRun(pullState);
    }

    const reply = `POST /repos/${s.github.slug}/issues/${s.github.number}/comments`;
    expect(writes()).toEqual(Array(4).fill(reply));
    await expectMentionRuns();
    // The run has no inline comment to react to, so the replies stay the only writes.
    expect(writes()).toHaveLength(4);
  },
  180_000,
);
