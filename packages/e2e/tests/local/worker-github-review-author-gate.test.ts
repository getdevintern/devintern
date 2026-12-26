/**
 * The review poller's author gate on the worker's own GitHub PR, fully offline.
 *
 * A real `devintern worker` opens PR #7 on the loopback fake
 * `providers/fake-github-worker-pulls.ts`, then reviews arrive from authors who
 * may or may not steer an agent run (`docs/code/pr-follow-up.md`):
 *
 * - no write access, or a permission lookup answering 404: ignored and settled;
 * - a permission lookup answering 502: nothing starts, evaluated again later;
 * - bots: never looked up; only `GITHUB_TRUSTED_BOTS` feedback reaches a run.
 *
 * Every scenario also asserts the product called no route the fake lacks.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { cliPath } from "../../helpers/fixture-workspace";
import { FAKE_REVIEWER_LOGIN } from "../../providers/fake-github-worker-pulls";
import type { FakeAuthor } from "../../providers/fake-github-worker-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

const BOT: FakeAuthor = { login: "some-review-app[bot]", type: "Bot" };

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

/** Start a worker (with `workspaceEnv` in the workspace `.env`) and open PR #7. */
async function agentPr(workspaceEnv?: string) {
  const fixture = new GitHubOfflineWorker();
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker, github } = fixture;
  if (workspaceEnv) writeFileSync(join(worker.workspaceDir, ".env"), `${workspaceEnv}\n`);
  const { branch, detail } = await fixture.openAgentPr();
  const head = fixture.remoteSha(branch)!;
  const prComments = github.comments.length;

  const reviewRuns = () =>
    (worker.agentInvocations() as Array<{ mode: string; promptMarkers?: string[] }>).filter(
      (i) => i.mode === "review",
    );
  const probes = (login: string) => github.permissionProbes.filter((l) => l === login).length;

  /** A `CHANGES_REQUESTED` review with one inline comment the fake agent can act on. */
  const requestChanges = (marker: string, author?: FakeAuthor, submittedAt?: string) => {
    const review = github.addReview(
      "CHANGES_REQUESTED",
      "Please change this.",
      author,
      submittedAt,
    );
    const comment = github.addReviewComment(
      `E2E_REVIEW_GREETING: greet the reviewer. ${marker}`,
      "src/greeting.ts",
      review,
    );
    return { review, comment };
  };

  /**
   * Wait for `count` more reads of the review list. A poll that starts a run
   * awaits it before the next read, so a run cannot still be pending after.
   */
  const morePolls = async (count = 4) => {
    const target = github.reviewListStatuses().length + count;
    await worker.waitFor(
      `${count} more review polls`,
      () => (github.reviewListStatuses().length >= target ? true : undefined),
      60_000,
    );
  };

  /** No agent run, reaction, reply, PR comment or push since the PR was opened. */
  const expectUntouched = () => {
    expect(reviewRuns(), detail()).toEqual([]);
    expect(github.reactions, detail()).toEqual([]);
    expect(github.workerReplies(), detail()).toEqual([]);
    expect(github.comments.length, detail()).toBe(prComments);
    expect(fixture.remoteSha(branch)).toBe(head);
  };

  /** Exactly one review run pushed a fix and acknowledged only `commentId`. */
  const expectOneRun = async (commentId: number) => {
    const headAfter = await fixture.waitForBranchHead(branch, head, 90_000);
    await worker.waitFor(
      "the reaction on the addressed comment",
      () => (github.reactions.length > 0 ? true : undefined),
      30_000,
    );
    await morePolls();
    expect(reviewRuns().length, detail()).toBe(1);
    expect(
      github.reactions.map((r) => r.commentId),
      detail(),
    ).toEqual([commentId]);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
  };

  const expectNoUnknownRoutes = () => {
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  };

  return {
    worker,
    github,
    detail,
    reviewRuns,
    probes,
    requestChanges,
    morePolls,
    expectUntouched,
    expectOneRun,
    expectNoUnknownRoutes,
  };
}

for (const { name, deny } of [
  { name: "without write access", deny: "read" },
  { name: "whose permission lookup answers 404", deny: "404" },
] as const) {
  cliTest(
    `a review by an author ${name} starts nothing and is settled`,
    async () => {
      const s = await agentPr();
      const { github, detail, probes } = s;
      const author: FakeAuthor = { login: "e2e-outsider", type: "User" };
      if (deny === "read") github.readOnlyLogins.add(author.login);
      else github.permissionStatus.set(author.login, 404);
      const { comment } = s.requestChanges("E2EPROMPTMARKEROUTSIDER", author);

      await s.worker.waitFor(
        "the permission probe",
        () => (probes(author.login) > 0 ? true : undefined),
        60_000,
      );
      await s.morePolls();
      const settledProbes = probes(author.login);
      await s.morePolls();

      s.expectUntouched();
      // One lookup, or two when a poll read the reviews just before the comment.
      expect(settledProbes, detail()).toBeLessThanOrEqual(2);
      expect(probes(author.login), detail()).toBe(settledProbes);
      // Settled: the review list revalidates and the comment cursor passed the comment.
      expect(github.reviewListStatuses().at(-1), detail()).toBe(304);
      expect(github.reviewCommentCursors().at(-1), detail()).toBe(comment.created_at);
      expect(s.worker.logs).toContain(`by @${author.login}: no write access`);
      s.expectNoUnknownRoutes();
    },
    180_000,
  );
}

cliTest(
  "a failing permission lookup starts nothing and the review is retried once it recovers",
  async () => {
    const s = await agentPr();
    const { github, detail } = s;
    github.permissionStatus.set(FAKE_REVIEWER_LOGIN, 502);
    const readsBefore = github.reviewListStatuses().length;
    const { comment } = s.requestChanges("E2EPROMPTMARKERRETRY");

    // Two failed evaluations prove a later poll looked at the same review again.
    const failure = `by @${FAKE_REVIEWER_LOGIN} not evaluated: permission lookup failed`;
    await s.worker.waitFor(
      "two failed evaluations of the review",
      () =>
        s.worker.logs.split(`changes-requested review on ${github.slug}#7 ${failure}`).length > 2
          ? true
          : undefined,
      90_000,
    );
    s.expectUntouched();
    // Neither the review ETag nor the comment cursor moved past the trigger.
    expect(github.reviewListStatuses().slice(readsBefore), detail()).not.toContain(304);
    expect(github.reviewCommentCursors(), detail()).not.toContain(comment.created_at);

    github.permissionStatus.delete(FAKE_REVIEWER_LOGIN);
    await s.expectOneRun(comment.id);
    s.expectNoUnknownRoutes();
  },
  240_000,
);

cliTest(
  "an untrusted bot's review starts nothing and stays out of a maintainer's run",
  async () => {
    const s = await agentPr();
    const { github, detail, probes } = s;
    const bot = s.requestChanges("E2EPROMPTMARKERBOT", BOT);
    await s.morePolls();
    s.expectUntouched();
    expect(github.permissionProbes, detail()).toEqual([]);

    // The bot's review is the newer one; it must not replace the maintainer's.
    const earlier = new Date(Date.parse(bot.review.submitted_at) - 1_000).toISOString();
    const human = s.requestChanges("E2EPROMPTMARKERHUMAN", undefined, earlier);
    await s.expectOneRun(human.comment.id);

    expect(s.reviewRuns()[0]!.promptMarkers, detail()).toEqual(["E2EPROMPTMARKERHUMAN"]);
    expect(probes(BOT.login), detail()).toBe(0);
    expect(s.worker.logs).toContain(`Ignoring input from bot @${BOT.login}`);
    s.expectNoUnknownRoutes();
  },
  240_000,
);

cliTest(
  "GITHUB_TRUSTED_BOTS lets that bot's review supply a run's feedback, but no lookalike user",
  async () => {
    const s = await agentPr(`GITHUB_TRUSTED_BOTS=${BOT.login}`);
    const { github, detail, probes } = s;

    // Same name without `[bot]` is a normal account: looked up, and denied here.
    const lookalike: FakeAuthor = { login: "some-review-app", type: "User" };
    github.readOnlyLogins.add(lookalike.login);
    s.requestChanges("E2EPROMPTMARKERLOOKALIKE", lookalike);
    await s.worker.waitFor(
      "the lookalike's permission probe",
      () => (probes(lookalike.login) > 0 ? true : undefined),
      60_000,
    );
    await s.morePolls();
    s.expectUntouched();

    // The poller itself never starts on a bot, so a maintainer's earlier review
    // (no inline comment) is the trigger; the run then acts on the newer one.
    const submittedAt = new Date().toISOString();
    const bot = s.requestChanges("E2EPROMPTMARKERBOT", BOT, submittedAt);
    github.addReview(
      "CHANGES_REQUESTED",
      "See the app's comment.",
      undefined,
      new Date(Date.parse(submittedAt) - 1_000).toISOString(),
    );
    await s.expectOneRun(bot.comment.id);

    expect(s.reviewRuns()[0]!.promptMarkers, detail()).toEqual(["E2EPROMPTMARKERBOT"]);
    expect(probes(BOT.login), detail()).toBe(0);
    s.expectNoUnknownRoutes();
  },
  240_000,
);
