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
 * of that on later polls. Every scenario also asserts the product called no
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

    // The bot's own comment is not feedback; a human review is.
    github.addReviewComment("Looks fine, I'll leave this one.", "src/greeting.ts");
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
