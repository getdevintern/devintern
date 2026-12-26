/**
 * `WEBHOOK_AUTO_REVIEW` in `webhook serve` review runs, offline.
 *
 * With the setting on, a review fix goes through the self-review loop
 * (review, fix, review) in the worktree and only then is pushed. The
 * deterministic agent's self-review fix adds its own line, so the pushed head
 * shows whether each of the two fixes is in it.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { BOT_MENTION, GitHubWebhookScenario } from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  agentInvocations,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";
import { queuedEventRows } from "../../helpers/webhook-server";

const cliTest = test.skipIf(!existsSync(cliPath));

const FEEDBACK_FIX = 'export const greeting = "Hello, reviewer!";\n';
const SELF_REVIEW_NOTE = "Changed by the self-review fix";
const LOOP_MODES = ["review", "auto-review-feedback", "auto-review-fix", "auto-review-feedback"];

let scenario: GitHubWebhookScenario | undefined;

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  await open?.dispose();
});

/** Deliver one `changes_requested` review with `env` set and wait for it to settle. */
async function runReview(env: Record<string, string>) {
  const s = (scenario = new GitHubWebhookScenario());
  await s.open({ env: { E2E_AUTO_REVIEW_FIX_NOTE: SELF_REVIEW_NOTE, ...env } });
  const { gitBin, remote, invocationsPath } = s.standalone;
  const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
  const comment = s.github.addReviewComment(
    "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING",
    "src/greeting.ts",
    review,
  );
  const headBefore = revParse(gitBin, remote, AGENT_BRANCH);
  const accepted = await s.deliver("pull_request_review", s.reviewPayload({ reviewId: review.id }));
  expect(accepted.status, s.diagnostics()).toBe(200);
  await s.waitFor("the delivery to settle", () => s.deliverySettled(accepted.deliveryId));
  await s.waitFor("the queue to empty", () => queuedEventRows(s.server.queueDbPath).length === 0);

  const greetingAt = (branchRef: string) => showFile(gitBin, remote, branchRef, "src/greeting.ts");
  return {
    s,
    modes: () => agentInvocations(invocationsPath).map((entry) => entry.mode),
    /** One plain push, one reaction on the comment, one succeeded run, no leaks. */
    expectDeliveredOnce() {
      expect(s.pushLines(), s.diagnostics()).toHaveLength(1);
      expect(s.pushLines()[0]).not.toMatch(/--force|\s-f(\s|$)|\+refs|--no-verify/);
      expect(s.github.reactions).toEqual([
        { kind: "pulls", commentId: comment.id, content: "hooray" },
      ]);
      expect(s.runs().map((run) => run.status)).toEqual(["succeeded"]);
      expect(s.github.unexpectedRequests).toEqual([]);
      expect(s.secretsInOutput()).toEqual([]);
      expect(s.secretsInFiles()).toEqual([]);
    },
    /** The pushed head is the self-review fix, on the feedback fix, on the old head. */
    expectBothFixes() {
      const head = revParse(gitBin, remote, AGENT_BRANCH);
      const [feedbackFix, ...others] = commitParents(gitBin, remote, head);
      expect(others).toEqual([]);
      expect(commitParents(gitBin, remote, feedbackFix!), s.diagnostics()).toEqual([headBefore]);
      expect(greetingAt(`${AGENT_BRANCH}~1`)).toBe(FEEDBACK_FIX);
      expect(greetingAt(AGENT_BRANCH)).toBe(`${FEEDBACK_FIX}// ${SELF_REVIEW_NOTE}\n`);
    },
    /** The pushed head is the feedback fix alone. */
    expectFeedbackFixOnly() {
      const head = revParse(gitBin, remote, AGENT_BRANCH);
      expect(commitParents(gitBin, remote, head), s.diagnostics()).toEqual([headBefore]);
      expect(greetingAt(AGENT_BRANCH)).toBe(FEEDBACK_FIX);
    },
    /** The loop's closing line was printed before the push started. */
    expectLoopBeforePush(closingLine: string) {
      const output = s.server.stdout;
      const done = output.indexOf(closingLine);
      expect(done, s.diagnostics()).toBeGreaterThan(-1);
      expect(output.indexOf("📤 Pushing")).toBeGreaterThan(done);
    },
  };
}

cliTest(
  "e2e-webhook-auto-review-before-push: a review fix is self-reviewed and fixed again before one push",
  async () => {
    const run = await runReview({ WEBHOOK_AUTO_REVIEW: "true" });

    expect(run.modes(), run.s.diagnostics()).toEqual(LOOP_MODES);
    run.expectLoopBeforePush("Auto-review completed successfully after 1 fix cycle(s)");
    run.expectBothFixes();
    run.expectDeliveredOnce();
  },
  180_000,
);

cliTest(
  "e2e-webhook-auto-review-before-push: without the setting no self-review turn runs",
  async () => {
    const run = await runReview({});

    expect(run.modes(), run.s.diagnostics()).toEqual(["review"]);
    run.expectFeedbackFixOnly();
    run.expectDeliveredOnce();
  },
  180_000,
);

cliTest(
  "e2e-webhook-auto-review-before-push: AUTO_REVIEW_ITERATIONS=1 stops an unsatisfied review and still pushes",
  async () => {
    const run = await runReview({
      WEBHOOK_AUTO_REVIEW: "true",
      AUTO_REVIEW_ITERATIONS: "1",
      E2E_AUTO_REVIEW_STUCK: "1",
    });

    expect(run.modes(), run.s.diagnostics()).toEqual(LOOP_MODES);
    // With a higher cap this reviewer is stopped as `non_convergent` instead.
    expect(run.s.server.stderr).toContain(
      "some issues remain after 1 fix cycle(s) (stop reason: cap)",
    );
    run.expectLoopBeforePush("Reached the 1-fix-cycle cap with 1 unresolved");
    run.expectBothFixes();
    run.expectDeliveredOnce();
  },
  180_000,
);
