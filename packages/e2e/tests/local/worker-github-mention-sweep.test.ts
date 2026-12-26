/**
 * A real `devintern worker` sweeps the repository for `@mention`s of the bot on
 * PRs a human opened, fully offline.
 *
 * The token's user is a `Bot` (so the sweep has a bot name to match) and the
 * worker has no task of its own: the only work is the mention. The fake
 * `providers/fake-github-worker-pulls.ts` serves the repo-wide
 * `issues/comments?since=` and `pulls/comments?since=` feeds, a human-authored
 * PR #7 whose head branch lives on a local bare remote, and (per test) a
 * closed, merged or fork PR. Mentions are created after the worker started,
 * because the sweep cursors start at worker start. Every scenario also asserts
 * the product called no route the fake does not serve.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { cliPath } from "../../helpers/fixture-workspace";
import { FAKE_GITHUB_LOGIN } from "../../providers/fake-github-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

const BOT_MENTION = `@${FAKE_GITHUB_LOGIN}`;
const HUMAN_BRANCH = "feature/human-change";
const MENTION_TEXT = `${BOT_MENTION} E2E_REVIEW_GREETING: please greet the reviewer.`;
const QUESTION_TEXT = `${BOT_MENTION} E2E_REVIEW_QUESTION: why is this a constant?`;
const QUIET_MS = 4_000;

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

/** A worker with a Bot token, a human PR #7, started and past its first sweep. */
async function startSweepingWorker() {
  const fixture = new GitHubOfflineWorker({ botUser: true });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker, github } = fixture;
  const headBefore = await fixture.seedHumanPr(HUMAN_BRANCH);
  const detail = () =>
    `${worker.tail()}\nrequests: ${JSON.stringify(github.requests.slice(-30))}\nunexpected: ${JSON.stringify(github.unexpectedRequests)}`;
  // A worker needs configured work to stay up; one injected task that changes
  // nothing satisfies that without opening a PR of its own.
  const idle = await worker.addTask({ title: "Idle", body: "E2E_NO_CHANGE: change nothing." });
  worker.start();
  await worker.waitForReady();
  await worker.waitForSettled(idle.id);
  const baselineRuns = worker.agentInvocations().length;
  // The cursors start at the first sweep: a mention must be created after it.
  await worker.waitFor(
    "the first mention sweep to read both feeds",
    () =>
      ["/issues/comments", "/pulls/comments"].every((suffix) => github.writes("GET", suffix).length)
        ? true
        : undefined,
    30_000,
  );
  await Bun.sleep(50);
  const reviewRuns = () => worker.agentInvocations().filter((i) => i.mode === "review").length;
  /** Agent runs started after the idle task: nothing a mention caused. */
  const mentionRuns = () => worker.agentInvocations().length - baselineRuns;
  return { fixture, worker, github, headBefore, detail, reviewRuns, mentionRuns };
}

/** Fast-forward only: no force flag on any push, old head an ancestor of the new one. */
async function expectFastForward(
  fixture: GitHubOfflineWorker,
  before: string,
  after: string,
  detail: () => string,
) {
  await Bun.$`git --git-dir=${fixture.worker.remote} merge-base --is-ancestor ${before} ${after}`.quiet();
  const pushes = fixture.gitLines().filter((line) => line.startsWith("push "));
  expect(pushes.length, detail()).toBeGreaterThan(0);
  expect(
    pushes.filter((line) => /--force|\s-f\b/.test(line)),
    detail(),
  ).toEqual([]);
}

cliTest(
  "a mention in a conversation comment on a human PR runs the agent once and pushes a fast-forward",
  async () => {
    const { fixture, worker, github, headBefore, detail, reviewRuns } = await startSweepingWorker();
    const mention = github.addFeedIssueComment(MENTION_TEXT);

    await worker.waitFor(
      "the review agent run",
      () => (reviewRuns() > 0 ? true : undefined),
      60_000,
    );
    const headAfter = await fixture.waitForBranchHead(HUMAN_BRANCH, headBefore);
    expect(await worker.branchFile(HUMAN_BRANCH, "src/greeting.ts"), detail()).toBe(
      'export const greeting = "Hello, reviewer!";',
    );
    await expectFastForward(fixture, headBefore, headAfter, detail);
    expect(fixture.remoteSha(worker.baseBranch)).toBeDefined();

    // The product acknowledges the addressed comment: a reaction and/or a reply.
    await worker.waitFor(
      "the worker's answer on the PR",
      () =>
        github.reactions.some((r) => r.kind === "issues" && r.commentId === mention.id) ||
        github.comments.length > 0
          ? true
          : undefined,
      30_000,
    );
    const answers = () =>
      github.reactions.filter((r) => r.commentId === mention.id).length + github.comments.length;
    const answersBefore = answers();
    expect(answersBefore, detail()).toBeGreaterThan(0);
    await worker.waitFor(
      "the run record",
      () => (worker.runRecords().length > 0 ? true : undefined),
      30_000,
    );

    // More sweep ticks pass: the same comment id is not handled again.
    const requestsBefore = github.requests.length;
    await Bun.sleep(QUIET_MS);
    expect(github.requests.length, detail()).toBeGreaterThan(requestsBefore);
    expect(reviewRuns(), detail()).toBe(1);
    expect(answers(), detail()).toBe(answersBefore);
    expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "a mention in an inline review comment on a human PR runs the agent once",
  async () => {
    const { fixture, worker, github, headBefore, detail, reviewRuns } = await startSweepingWorker();
    const mention = github.addReviewComment(MENTION_TEXT, "src/greeting.ts");

    await worker.waitFor(
      "the review agent run",
      () => (reviewRuns() > 0 ? true : undefined),
      60_000,
    );
    const headAfter = await fixture.waitForBranchHead(HUMAN_BRANCH, headBefore);
    await expectFastForward(fixture, headBefore, headAfter, detail);
    await worker.waitFor(
      "the reaction on the inline comment",
      () =>
        github.reactions.some((r) => r.kind === "pulls" && r.commentId === mention.id)
          ? true
          : undefined,
      30_000,
    );
    await Bun.sleep(QUIET_MS);
    expect(reviewRuns(), detail()).toBe(1);
    expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

cliTest(
  "a question gets its answer, in the thread or as one PR comment, and no commit",
  async () => {
    const { fixture, worker, github, headBefore, detail, reviewRuns } = await startSweepingWorker();
    const inline = github.addReviewComment(QUESTION_TEXT, "src/greeting.ts");
    await worker.waitFor(
      "the answer in the thread",
      () => (github.workerReplies().length > 0 ? true : undefined),
      60_000,
    );
    expect(github.workerReplies()[0], detail()).toMatchObject({
      in_reply_to_id: inline.id,
      body: expect.stringContaining("No change made. E2E answer: see src/greeting.ts:1."),
    });
    expect(github.comments, detail()).toEqual([]);

    github.addFeedIssueComment(QUESTION_TEXT);
    await worker.waitFor(
      "the answer on the PR",
      () => (github.comments.length > 0 ? true : undefined),
      60_000,
    );
    const answer = github.comments[0]!.body;
    expect(answer).toContain("E2E_REVIEW_QUESTION: why is this a constant?");
    expect(answer).toContain("No change made. E2E answer: see src/greeting.ts:1.");
    // The same answer arrives in the feed, written by a person's account.
    github.addFeedIssueComment(`${BOT_MENTION}\n${answer}`);

    await Bun.sleep(QUIET_MS);
    expect(reviewRuns(), detail()).toBe(2);
    expect(github.workerReplies(), detail()).toHaveLength(1);
    expect(github.comments, detail()).toHaveLength(1);
    expect(github.reactions, detail()).toEqual([]);
    expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headBefore);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

for (const state of ["closed", "merged"] as const) {
  cliTest(
    `a mention on a ${state} PR gets exactly one reply and starts no run`,
    async () => {
      const { fixture, worker, github, headBefore, detail, reviewRuns, mentionRuns } =
        await startSweepingWorker();
      github.pullState = state;
      github.addFeedIssueComment(MENTION_TEXT);

      await worker.waitFor(
        "the closed-PR reply",
        () => (github.comments.length > 0 ? true : undefined),
        60_000,
      );
      await Bun.sleep(QUIET_MS);
      expect(github.comments.length, detail()).toBe(1);
      expect(github.comments[0]!.body).toContain(`This PR is already ${state}`);
      expect(reviewRuns(), detail()).toBe(0);
      expect(mentionRuns(), detail()).toBe(0);
      expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headBefore);
      expect(github.reactions, detail()).toEqual([]);
      expect(github.unexpectedRequests, detail()).toEqual([]);
    },
    180_000,
  );
}

cliTest(
  "a mention on an open fork PR starts no run and never pushes; only a collaborator gets one explanation",
  async () => {
    const { fixture, worker, github, headBefore, detail, reviewRuns, mentionRuns } =
      await startSweepingWorker();
    github.headRepoFullName = "e2e-fork-owner/fixture";
    github.readOnlyLogins.add("e2e-outsider");
    github.addFeedIssueComment(MENTION_TEXT, { login: "e2e-outsider", type: "User" });
    const collaboratorMention = github.addFeedIssueComment(MENTION_TEXT);

    await worker.waitFor(
      "the fork explanation",
      () => (github.comments.length > 0 ? true : undefined),
      60_000,
    );
    await worker.waitFor(
      "both mentions to be swept",
      () =>
        github.permissionProbes.includes("e2e-outsider") &&
        worker.logs.split("skipping mention on fork PR").length - 1 >= 2
          ? true
          : undefined,
      30_000,
    );
    await Bun.sleep(QUIET_MS);
    expect(github.comments.length, detail()).toBe(1);
    expect(github.comments[0]!.body).toContain("fork");
    expect(collaboratorMention.id).toBeGreaterThan(0);
    expect(github.permissionProbes, detail()).toContain("e2e-outsider");
    expect(github.comments[0]!.body, detail()).not.toContain("e2e-outsider");
    expect(reviewRuns(), detail()).toBe(0);
    expect(mentionRuns(), detail()).toBe(0);
    expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headBefore);
    expect(github.writes("POST", "/reactions"), detail()).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

cliTest(
  "a mention authored by a Bot user starts nothing",
  async () => {
    const { fixture, github, headBefore, detail, reviewRuns, mentionRuns } =
      await startSweepingWorker();
    github.addFeedIssueComment(MENTION_TEXT, { login: "some-app[bot]", type: "Bot" });
    github.addFeedIssueComment(MENTION_TEXT, { login: "plain-app", type: "Bot" });
    const bar = github.requests.length;
    await Bun.sleep(QUIET_MS);
    expect(github.requests.length, detail()).toBeGreaterThan(bar);
    expect(reviewRuns(), detail()).toBe(0);
    expect(mentionRuns(), detail()).toBe(0);
    expect(github.comments, detail()).toEqual([]);
    expect(github.reactions, detail()).toEqual([]);
    expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headBefore);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  120_000,
);
