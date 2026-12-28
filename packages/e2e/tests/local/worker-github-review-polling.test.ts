/**
 * A real `devintern worker` follows up review feedback on its own GitHub PR,
 * fully offline.
 *
 * The worker runs an injected task, pushes `feature/<key>` to a local bare
 * remote (`https://github.com/e2e-org/fixture.git` mapped by Git), and opens
 * PR #7 on the loopback fake `providers/fake-github-worker-pulls.ts`. The test
 * then acts as a human reviewer: a `CHANGES_REQUESTED` review with an inline
 * comment. The worker's review poller must run the agent in review mode,
 * fast-forward the PR branch, reply on the comment thread, and not repeat any
 * of that on later polls. Single inline comments by the token's own user, with
 * no review and no mention, must do the same. Every scenario also asserts the product called no
 * route the fake does not serve.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { cliPath } from "../../helpers/fixture-workspace";
import { FAKE_GITHUB_LOGIN } from "../../providers/fake-github-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<{ label: string; run: () => Promise<void> }> = [];
afterEachCleanup(async () => {
  const residue: string[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup.run();
    } catch (error) {
      residue.push(`${cleanup.label}: ${(error as Error).message}`);
    }
  }
  if (residue.length > 0) console.error(`Cleanup left residue:\n${residue.join("\n")}`);
});

cliTest(
  "the worker addresses reviewer feedback on its own PR once and replies",
  async () => {
    const fixture = new GitHubOfflineWorker();
    cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
    await fixture.setup();
    const { worker, github } = fixture;
    const detail = () =>
      `${worker.tail()}\nrequests: ${JSON.stringify(github.requests.slice(-25))}\nunexpected: ${JSON.stringify(github.unexpectedRequests)}`;

    const task = await worker.addTask({
      title: "Expand the greeting",
      body: "Change the greeting to Hello, world! and run bun test.",
    });
    worker.start();
    await worker.waitForReady();
    const { task: settled } = await worker.waitForSettled(task.id);
    expect(settled.status, detail()).toBe("done");

    const branch = `feature/${task.task_key}`;
    expect(github.created?.head, detail()).toBe(branch);
    expect(github.created?.base).toBe(worker.baseBranch);
    expect(worker.agentInvocations()).toEqual([{ mode: "implement" }]);
    const headBefore = fixture.remoteSha(branch)!;

    // The worker's own comment, under the token user's account, is not feedback; a human review is.
    github.addReviewComment("Answered. <!-- devintern:reply -->", "src/greeting.ts");
    github.reviewComments[0]!.user.login = FAKE_GITHUB_LOGIN;
    const review = github.addReview("CHANGES_REQUESTED", "Please greet the reviewer instead.");
    const comment = github.addReviewComment(
      "E2E_REVIEW_GREETING: greet the reviewer here.",
      "src/greeting.ts",
      review,
    );

    await worker.waitFor(
      "the review agent run",
      () => (worker.agentInvocations().some((i) => i.mode === "review") ? true : undefined),
      60_000,
    );
    const headAfter = await fixture.waitForBranchHead(branch, headBefore);
    expect(headAfter, detail()).not.toBe(headBefore);
    expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, reviewer!";',
    );
    // The product marks an addressed inline comment with a reaction.
    await worker.waitFor(
      "the worker's reaction on the review comment",
      () =>
        github.reactions.some((r) => r.kind === "pulls" && r.commentId === comment.id)
          ? true
          : undefined,
      30_000,
    );
    expect(
      github.reactions.map((r) => r.commentId),
      detail(),
    ).toEqual([comment.id]);

    // Fast-forward only: the old head is an ancestor of the new one.
    await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${headBefore} ${headAfter}`.quiet();
    const pushes = fixture.gitLines().filter((line) => line.startsWith("push "));
    expect(
      pushes.filter((line) => /--force|\s-f\b/.test(line)),
      detail(),
    ).toEqual([]);

    // More polls pass: the same feedback is not handled twice.
    const reviewRuns = () => worker.agentInvocations().filter((i) => i.mode === "review").length;
    const repliesBefore = github.workerReplies().length;
    const reactionsBefore = github.reactions.length;
    const requestsBefore = github.requests.length;
    await Bun.sleep(4_000);
    expect(github.requests.length, detail()).toBeGreaterThan(requestsBefore);
    expect(reviewRuns(), detail()).toBe(1);
    expect(github.workerReplies().length).toBe(repliesBefore);
    expect(github.reactions.length).toBe(reactionsBefore);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

/** Open the worker's PR; the token user has no bot identity, so nobody can be mentioned. */
async function openPr() {
  const fixture = new GitHubOfflineWorker();
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { branch, detail } = await fixture.openAgentPr();
  const { worker, github } = fixture;
  const reviewRuns = () => worker.agentInvocations().filter((i) => i.mode === "review").length;
  /** GitHub's "Add single comment" by the PR's own author. */
  const singleComment = (body: string, login = FAKE_GITHUB_LOGIN) => {
    const review = github.addReview("COMMENTED", "", { login, type: "User" });
    return github.addReviewComment(body, "src/greeting.ts", review);
  };
  /** The worker's replies; its account also wrote the top-level comments here. */
  const threadReplies = () => github.reviewComments.filter((c) => c.in_reply_to_id !== undefined);
  /** Polls that start after now and finish: a poll awaits its run before the next read. */
  const morePolls = async (count = 4) => {
    const target = github.reviewListStatuses().length + count;
    await worker.waitFor(
      `${count} more review polls`,
      () => (github.reviewListStatuses().length >= target ? true : undefined),
      60_000,
    );
  };
  return {
    fixture,
    worker,
    github,
    branch,
    detail,
    reviewRuns,
    singleComment,
    threadReplies,
    morePolls,
  };
}

cliTest(
  "a single inline comment without a mention is addressed once; an outsider's starts nothing",
  async () => {
    const s = await openPr();
    const { fixture, worker, github, branch, detail } = s;
    const headBefore = fixture.remoteSha(branch)!;

    github.readOnlyLogins.add("e2e-outsider");
    s.singleComment("E2E_REVIEW_GREETING: from an outsider.", "e2e-outsider");
    await worker.waitForOutput(/by @e2e-outsider: no write access/, 60_000, "the author gate");
    await s.morePolls();
    expect(s.reviewRuns(), detail()).toBe(0);

    const comment = s.singleComment("E2E_REVIEW_GREETING: greet the reviewer here.");
    const headAfter = await fixture.waitForBranchHead(branch, headBefore, 90_000);
    await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${headBefore} ${headAfter}`.quiet();
    await worker.waitForOutput(/#7 feedback addressed/, 30_000, "the settled run");
    await s.morePolls();
    expect(s.reviewRuns(), detail()).toBe(1);
    expect(
      github.reactions.map((r) => r.commentId),
      detail(),
    ).toEqual([comment.id]);
    expect(s.threadReplies(), detail()).toEqual([]);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  240_000,
);

cliTest(
  "two single comments get their own outcomes in one run, and the worker's reply starts none",
  async () => {
    const s = await openPr();
    const { fixture, worker, github, branch, detail } = s;
    const headBefore = fixture.remoteSha(branch)!;

    // Added in one tick, so no poll sees only the first.
    const question = s.singleComment("E2E_REVIEW_QUESTION: why this greeting?");
    const change = s.singleComment("E2E_REVIEW_GREETING: greet the reviewer here.");
    const headAfter = await fixture.waitForBranchHead(branch, headBefore, 90_000);
    await worker.waitForOutput(/#7 feedback addressed/, 30_000, "the settled run");
    await s.morePolls();
    expect(s.reviewRuns(), detail()).toBe(1);
    expect(
      github.reactions.map((r) => r.commentId),
      detail(),
    ).toEqual([change.id]);
    const replies = s.threadReplies();
    expect(replies.length, detail()).toBe(1);
    expect(JSON.stringify(replies[0]), detail()).toContain("E2E answer");
    expect(replies[0]?.in_reply_to_id, detail()).toBe(question.id);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  240_000,
);
