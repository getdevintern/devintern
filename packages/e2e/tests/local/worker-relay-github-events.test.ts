/**
 * A real `devintern worker` handles GitHub PR events delivered by the relay,
 * fully offline.
 *
 * `FakeRelay` stands in for the hosted relay and
 * `providers/fake-github-worker-pulls.ts` for `api.github.com`; the repository
 * is verified in the seeded relay state and `poll_interval` is an hour. The
 * pollers only run their startup tick, before the work under test exists, so a
 * relay envelope is the only thing that can start a run.
 */

import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { FakeRelay } from "../../helpers/fake-relay";
import type { FakeRelayEnvelope } from "../../helpers/fake-relay";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { writeRelayState } from "../../helpers/relay-state";
import { FAKE_GITHUB_LOGIN } from "../../providers/fake-github-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Far longer than the test, so no poll timer fires during it. */
const POLL_INTERVAL_SECONDS = 3600;
/** Upper bound from publish to agent start. */
const RELAY_START_BOUND_MS = 30_000;
const QUIET_MS = 3_000;
const HUMAN_BRANCH = "feature/human-change";
const MENTION_TEXT = `@${FAKE_GITHUB_LOGIN} E2E_REVIEW_GREETING: please greet the reviewer.`;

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
  if (residue.length > 0) throw new Error(`Cleanup left residue:\n${residue.join("\n")}`);
});

/** Every fake credential of this file, raw and URL-encoded. */
const secrets: string[] = [];
const addSecret = (secret: string) => secrets.push(secret, encodeURIComponent(secret));
const redact = (text: string) =>
  secrets.reduce((result, secret) => result.replaceAll(secret, "[redacted]"), text);

/** Run a test body, redacting errors: worker wait timeouts quote the raw log tail. */
const redacted = (body: () => Promise<void>) => () =>
  body().catch((error: Error) => {
    error.message = redact(error.message);
    if (error.stack) error.stack = redact(error.stack);
    throw error;
  });

/** Fake relay plus offline GitHub worker, paired but not yet started. */
async function openRelayFixture({
  env,
  ...options
}: { botUser?: boolean; env?: Record<string, string> } = {}) {
  const relayToken = `drt_e2e${randomBytes(12).toString("hex")}`;
  addSecret(relayToken);
  const relay = new FakeRelay({ token: relayToken });
  cleanups.push({ label: "fake relay", run: () => relay.cleanup() });
  const fixture = new GitHubOfflineWorker({
    ...options,
    pollIntervalSeconds: POLL_INTERVAL_SECONDS,
    env: { WORKER_RELAY_URL: relay.url, ...env },
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker, github } = fixture;
  addSecret(github.token);
  writeRelayState(worker.workspaceDir, relay.url, relayToken, [github.slug]);

  const detail = () =>
    redact(`${fixture.detail()}\nrelay: ${JSON.stringify(relay.requests.slice(-10))}`);
  const reviewRuns = () => worker.agentInvocations().filter((i) => i.mode === "review").length;
  /** Pushes of `branch`; startup also runs a push-access probe, which is not one. */
  const pushes = (branch: string) =>
    fixture.gitLines().filter((line) => line.startsWith("push ") && line.includes(branch));
  const cursor = () => Number(worker.pollCursor(`relay:${relay.url}`) ?? 0);

  /**
   * Wait until the envelope is durably settled (the cursor only commits after
   * its run finished) and the worker long-polls from it.
   */
  const settled = (envelope: FakeRelayEnvelope) =>
    worker.waitFor(
      `the relay cursor to reach ${envelope.seq}`,
      () =>
        cursor() >= envelope.seq && relay.requests.some((r) => r.cursor === String(envelope.seq))
          ? true
          : undefined,
      90_000,
    );

  /** Strict fakes, live worker, and no credential in the worker output. */
  const expectHealthy = () => {
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(relay.unexpectedRequests, detail()).toEqual([]);
    expect(
      relay.requests.every((r) => r.authorized),
      detail(),
    ).toBe(true);
    expect(worker.running, detail()).toBe(true);
    for (const secret of secrets) {
      expect(worker.logs.includes(secret), "worker output contains a credential").toBe(false);
    }
  };

  return {
    fixture,
    worker,
    github,
    relay,
    detail,
    reviewRuns,
    pushes,
    settled,
    expectHealthy,
  };
}

/** The old head is an ancestor of the new one and no push was forced. */
async function expectFastForward(remote: string, before: string, after: string, pushes: string[]) {
  await Bun.$`git --git-dir=${remote} merge-base --is-ancestor ${before} ${after}`.quiet();
  expect(pushes.filter((line) => /--force|\s-f\b/.test(line))).toEqual([]);
}

cliTest(
  "a relayed pr.review_submitted addresses the worker's own PR once; redelivery runs nothing",
  redacted(async () => {
    const { fixture, worker, github, relay, detail, reviewRuns, pushes, settled, expectHealthy } =
      await openRelayFixture();
    const { branch } = await fixture.openAgentPr();
    const headBefore = fixture.remoteSha(branch)!;
    const pushesBefore = pushes(branch).length;

    const review = github.addReview("CHANGES_REQUESTED", "Please greet the reviewer instead.");
    const comment = github.addReviewComment(
      "E2E_REVIEW_GREETING: greet the reviewer here.",
      "src/greeting.ts",
      review,
    );
    // Polling does not pick the review up by itself.
    await Bun.sleep(QUIET_MS);
    expect(reviewRuns(), detail()).toBe(0);

    const event = {
      eventType: "pr.review_submitted" as const,
      repo: github.slug,
      pr: github.number,
      deliveryId: crypto.randomUUID(),
      ts: review.submitted_at,
    };
    const first = relay.publishPullRequestEvent(event);
    await worker.waitFor(
      "the relayed review run",
      () => (reviewRuns() > 0 ? true : undefined),
      RELAY_START_BOUND_MS,
    );
    await settled(first);

    const headAfter = fixture.remoteSha(branch)!;
    expect(headAfter, detail()).not.toBe(headBefore);
    expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, reviewer!";',
    );
    await expectFastForward(worker.remote, headBefore, headAfter, pushes(branch));
    expect(reviewRuns(), detail()).toBe(1);
    expect(pushes(branch).length, detail()).toBe(pushesBefore + 1);
    expect(
      github.reactions.map((r) => [r.kind, r.commentId]),
      detail(),
    ).toEqual([["pulls", comment.id]]);
    expect(github.workerReplies(), detail()).toEqual([]);

    const requestsBefore = github.requests.length;
    const replay = relay.publishPullRequestEvent(event);
    await settled(replay);
    // Deduped on the delivery id before any GitHub read or run.
    expect(github.requests.length, detail()).toBe(requestsBefore);
    expect(reviewRuns(), detail()).toBe(1);
    expect(pushes(branch).length, detail()).toBe(pushesBefore + 1);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.workerReplies(), detail()).toEqual([]);
    expectHealthy();
  }),
  180_000,
);

cliTest(
  "a relayed pr.comment_created runs only for a mention, once across redelivery and a sweep",
  redacted(async () => {
    const fixtureParts = await openRelayFixture({ botUser: true });
    const { fixture, worker, github, relay, detail, reviewRuns, pushes, settled } = fixtureParts;
    const headBefore = await fixture.seedHumanPr(HUMAN_BRANCH);
    // A worker needs pending work to start; this task changes nothing.
    const idleTask = { title: "Idle", body: "E2E_NO_CHANGE: change nothing." };
    const idle = await worker.addTask(idleTask);
    worker.start();
    await worker.waitForReady();
    await worker.waitForSettled(idle.id);
    // The startup sweep sets its cursors; later comments are newer than them.
    const feedReads = () => github.writes("GET", "/issues/comments").length;
    await worker.waitFor("the startup mention sweep", () => feedReads() > 0 || undefined, 30_000);
    const pushesBefore = pushes(HUMAN_BRANCH).length;
    const commentEvent = (commentId: number) => ({
      eventType: "pr.comment_created" as const,
      repo: github.slug,
      pr: github.number,
      commentId,
      deliveryId: crypto.randomUUID(),
    });
    const commentReads = (id: number) => github.writes("GET", `/issues/comments/${id}`).length;

    const plain = github.addFeedIssueComment("E2E_REVIEW_GREETING: nobody is mentioned here.");
    await settled(relay.publishPullRequestEvent(commentEvent(plain.id)));
    expect(commentReads(plain.id), detail()).toBe(1);
    expect(reviewRuns(), detail()).toBe(0);
    expect(github.permissionProbes, detail()).toEqual([]);
    expect(pushes(HUMAN_BRANCH).length, detail()).toBe(pushesBefore);
    expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headBefore);

    const mention = github.addFeedIssueComment(MENTION_TEXT);
    const event = commentEvent(mention.id);
    const first = relay.publishPullRequestEvent(event);
    await worker.waitFor(
      "the relayed mention run",
      () => (reviewRuns() > 0 ? true : undefined),
      RELAY_START_BOUND_MS,
    );
    await settled(first);
    const headAfter = fixture.remoteSha(HUMAN_BRANCH)!;
    expect(headAfter, detail()).not.toBe(headBefore);
    await expectFastForward(worker.remote, headBefore, headAfter, pushes(HUMAN_BRANCH));
    expect(reviewRuns(), detail()).toBe(1);
    expect(pushes(HUMAN_BRANCH).length, detail()).toBe(pushesBefore + 1);

    // Deduped on the delivery id before any GitHub read.
    const requestsBefore = github.requests.length;
    await settled(relay.publishPullRequestEvent(event));
    expect(github.requests.length, detail()).toBe(requestsBefore);
    expect(reviewRuns(), detail()).toBe(1);

    // Restart: the sweep polls at startup and re-reads the mention from its
    // old cursor. A later mention by a read-only user is the proof that the
    // sweep processed the feed past the handled one without running anything.
    // Check first: the next start() discards this daemon's output.
    fixtureParts.expectHealthy();
    await worker.stop();
    github.readOnlyLogins.add("e2e-outsider");
    github.addFeedIssueComment(MENTION_TEXT, { login: "e2e-outsider", type: "User" });
    const readsBefore = feedReads();
    await worker.addTask(idleTask);
    worker.start();
    await worker.waitForReady();
    await worker.waitForOutput(
      /@e2e-outsider does not have push access/,
      30_000,
      "the startup sweep to reach the later mention",
    );
    await Bun.sleep(QUIET_MS);
    expect(feedReads(), detail()).toBeGreaterThan(readsBefore);
    expect(worker.logs, detail()).not.toContain(`by @${mention.user.login}`);
    expect(reviewRuns(), detail()).toBe(1);
    expect(pushes(HUMAN_BRANCH).length, detail()).toBe(pushesBefore + 1);
    expect(fixture.remoteSha(HUMAN_BRANCH)).toBe(headAfter);
    fixtureParts.expectHealthy();
  }),
  240_000,
);

cliTest(
  "relayed single inline comments on the worker's own PR need no mention; its own reply runs nothing",
  redacted(async () => {
    const { fixture, worker, github, relay, detail, reviewRuns, pushes, settled, expectHealthy } =
      await openRelayFixture({ env: { GITHUB_BOT_ALIASES: "e2e-app" } });
    const { branch } = await fixture.openAgentPr();
    const headBefore = fixture.remoteSha(branch)!;
    const deliver = (ts: string) =>
      relay.publishPullRequestEvent({
        eventType: "pr.review_submitted",
        repo: github.slug,
        pr: github.number,
        deliveryId: crypto.randomUUID(),
        ts,
      });
    const single = (body: string) => {
      const review = github.addReview("COMMENTED", "");
      return { review, comment: github.addReviewComment(body, "src/greeting.ts", review) };
    };

    const question = single("E2E_REVIEW_QUESTION: why this greeting?");
    const change = single("E2E_REVIEW_GREETING: greet the reviewer here.");
    await settled(deliver(change.review.submitted_at));

    const headAfter = fixture.remoteSha(branch)!;
    expect(headAfter, detail()).not.toBe(headBefore);
    await expectFastForward(worker.remote, headBefore, headAfter, pushes(branch));
    expect(reviewRuns(), detail()).toBe(1);
    expect(
      github.reactions.map((r) => r.commentId),
      detail(),
    ).toEqual([change.comment.id]);
    expect(github.workerReplies().length, detail()).toBe(1);
    expect(github.reviewComments.at(-1)?.in_reply_to_id, detail()).toBe(question.comment.id);

    // GitHub reports the worker's thread reply as a submitted review too.
    await settled(deliver(github.reviews.at(-1)!.submitted_at));
    expect(worker.logs, detail()).toContain(`${github.slug}#7 skipped; nothing to address`);
    expect(reviewRuns(), detail()).toBe(1);
    expect(github.workerReplies().length, detail()).toBe(1);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expectHealthy();
  }),
  180_000,
);
