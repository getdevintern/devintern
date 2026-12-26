/**
 * Usage limits during review runs in `devintern webhook serve`, offline.
 *
 * The server runs a two-entry `AGENT_HARNESS=claude-code,codex` chain whose
 * CLIs are shell stubs (`helpers/harness-stubs.ts`). A limited run must be
 * finished by the next harness; with every harness limited the queue must
 * pause, keep its events across a restart, and run each one once when a window
 * ends. Limits are text messages unless a test uses the `event-limit` stub. No
 * real agent CLI is involved.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  BOT_MENTION,
  GitHubWebhookScenario,
  QUIET_PERIOD_MS,
} from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  agentInvocations,
  cleanupScenario,
  commitParents,
  deliver,
  deliverySettled,
  diagnostics,
  expectNoSecretsInOutput,
  expectUnregisteredNoteIgnored,
  noteHook,
  openScenario,
  registerMergeRequest,
  revParse,
  showFile,
  waitFor,
} from "../../helpers/gitlab-webhook-scenario";
import type { ScenarioOwner } from "../../helpers/gitlab-webhook-scenario";
import { configureWebhookFailover, invocationCount } from "../../helpers/harness-stubs";
import type { ConfigureFailoverOptions, FailoverStubs } from "../../helpers/harness-stubs";
import { queuedEventRows, runHarnessRows } from "../../helpers/webhook-server";

const cliTest = test.skipIf(!existsSync(cliPath));

const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';
const PAUSE_LINE = "Pausing webhook queue until";
const RESUME_LINE = "resuming webhook queue";
/** `requeuePending` gives the attempt back, so a deferral does not use one up. */
const PENDING = { status: "pending", attempts: 0 };

let github: GitHubWebhookScenario | undefined;
const gitlab: ScenarioOwner = {};

afterEachCleanup(async () => {
  const open = github;
  github = undefined;
  try {
    await open?.dispose();
  } finally {
    await cleanupScenario(gitlab);
  }
});

const spawns = (stubs: FailoverStubs) => ({
  claude: invocationCount(stubs.primaryInvocations),
  codex: invocationCount(stubs.fallbackInvocations),
});

/** GitHub scenario with the stub chain, PR #7, and one unresolved inline comment. */
async function openGitHub(failover: ConfigureFailoverOptions) {
  const s = (github = new GitHubWebhookScenario());
  let stubs!: FailoverStubs;
  await s.open({
    prepare: () => {
      stubs = configureWebhookFailover(s.standalone.root, s.standalone.env, failover);
    },
  });
  const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
  const comment = s.github.addReviewComment(
    "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING E2EPROMPTMARKERFIRST",
    "src/greeting.ts",
    review,
  );
  const { gitBin, remote } = s.standalone;
  const head = () => revParse(gitBin, remote, AGENT_BRANCH);
  const headBefore = head();
  return {
    s,
    stubs,
    head,
    headBefore,
    payload: s.reviewPayload({ reviewId: review.id }),
    queued: () => queuedEventRows(s.server.queueDbPath),
    /** One fast-forward push of the review edit and one reaction on the comment. */
    expectAddressedOnce() {
      expect(commitParents(gitBin, remote, head()), s.diagnostics()).toEqual([headBefore]);
      expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
      expect(s.pushLines(), s.diagnostics()).toHaveLength(1);
      expect(s.pushLines()[0]).not.toMatch(/--force|\s-f(\s|$)|\+refs/);
      expect(s.github.reactions).toEqual([
        { kind: "pulls", commentId: comment.id, content: "hooray" },
      ]);
    },
    /** The branch, the PR and the queued events are as they were before the run. */
    expectUntouched() {
      expect(head()).toBe(headBefore);
      expect(s.pushLines()).toEqual([]);
      expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
    },
    expectNoLeaks() {
      expect(s.github.unexpectedRequests).toEqual([]);
      expect(s.secretsInOutput()).toEqual([]);
      expect(s.secretsInFiles()).toEqual([]);
    },
  };
}

/** A second PR comment for the bot whose run changes nothing. */
const secondComment = (s: GitHubWebhookScenario) =>
  s.issueCommentPayload(`${BOT_MENTION} E2E_NO_CHANGE E2EPROMPTMARKERSECOND`);

cliTest(
  "e2e-webhook-usage-limit-failover-github: a usage-limited GitHub review is finished once by the next harness",
  async () => {
    const t = await openGitHub({});
    const { s, stubs, payload } = t;

    const accepted = await s.deliver("pull_request_review", payload);
    expect(accepted.status, s.diagnostics()).toBe(200);
    expect(accepted.body.message).toBe("Review processing started");
    await s.waitFor("the delivery to settle", () => s.deliverySettled(accepted.deliveryId));
    await s.waitFor("the queue to empty", () => t.queued().length === 0);

    expect(spawns(stubs), s.diagnostics()).toEqual({ claude: 1, codex: 1 });
    expect(agentInvocations(s.standalone.invocationsPath)).toEqual([
      { mode: "review", promptMarkers: ["E2EPROMPTMARKERFIRST"] },
    ]);
    t.expectAddressedOnce();
    expect(s.server.stdout).toContain("failing over to codex");
    expect(s.server.stderr).not.toContain(PAUSE_LINE);
    expect(runHarnessRows(s.server.queueDbPath)).toEqual([
      { status: "deferred", harness: "claude-code" },
      { status: "succeeded", harness: "codex" },
    ]);
    const health = await s.server.harnessHealth();
    expect(health.active).toBe("codex");
    expect(Object.keys(health.rateLimitedUntil)).toEqual(["claude-code"]);
    expect(health.rateLimitedUntil["claude-code"]).toBeGreaterThan(Date.now());

    const requestsBefore = s.github.requests.length;
    const replay = await s.deliver("pull_request_review", payload, accepted.deliveryId);
    expect(replay.status).toBe(200);
    expect(replay.body.message).toBe("Duplicate delivery");
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(spawns(stubs)).toEqual({ claude: 1, codex: 1 });
    expect(s.github.requests.length).toBe(requestsBefore);
    t.expectAddressedOnce();
    t.expectNoLeaks();
  },
  180_000,
);

cliTest(
  "e2e-webhook-usage-limit-failover-github: a limit reported as typed events waits until its reset time",
  async () => {
    const t = await openGitHub({ primary: "event-limit" });
    const { s, stubs, payload } = t;

    const accepted = await s.deliver("pull_request_review", payload);
    expect(accepted.status, s.diagnostics()).toBe(200);
    await s.waitFor("the delivery to settle", () => s.deliverySettled(accepted.deliveryId));

    expect(spawns(stubs), s.diagnostics()).toEqual({ claude: 1, codex: 1 });
    t.expectAddressedOnce();
    const health = await s.server.harnessHealth();
    expect(health.active).toBe("codex");
    // The stub's reset is an hour after setup; an unconfirmed window is 10 minutes.
    const minutesLeft = (health.rateLimitedUntil["claude-code"]! - Date.now()) / 60_000;
    expect(minutesLeft, s.diagnostics()).toBeGreaterThan(50);
    expect(minutesLeft).toBeLessThanOrEqual(60);
    t.expectNoLeaks();
  },
  180_000,
);

cliTest(
  "e2e-webhook-usage-limit-pause-drain: with every harness limited the queue pauses and stays paused after a restart",
  async () => {
    const t = await openGitHub({ fallback: "limit" });
    const { s, stubs, payload } = t;

    const first = await s.deliver("pull_request_review", payload);
    expect(first.status, s.diagnostics()).toBe(200);
    await s.waitFor("the queue to pause", () => s.server.stderr.includes(PAUSE_LINE));
    await s.waitFor("the event to be pending", () => t.queued()[0]?.status === "pending");
    expect(spawns(stubs), s.diagnostics()).toEqual({ claude: 1, codex: 1 });

    const second = await s.deliver("issue_comment", secondComment(s));
    expect(second.status, s.diagnostics()).toBe(200);
    expect(second.body.message).toBe("Comment processing started");

    /** Both events wait, nothing has run since the two limited spawns. */
    const expectPaused = async () => {
      await Bun.sleep(QUIET_PERIOD_MS);
      expect(t.queued(), s.diagnostics()).toEqual([PENDING, PENDING]);
      expect(spawns(stubs), s.diagnostics()).toEqual({ claude: 1, codex: 1 });
      expect(s.deliverySettled(first.deliveryId)).toBe(false);
      expect(s.deliverySettled(second.deliveryId)).toBe(false);
      t.expectUntouched();
      const { rateLimitedUntil } = await s.server.harnessHealth();
      expect(Object.keys(rateLimitedUntil).sort()).toEqual(["claude-code", "codex"]);
      return rateLimitedUntil;
    };
    const windows = await expectPaused();
    expect(s.secretsInOutput()).toEqual([]);

    await s.restartServer();
    expect(s.server.stdout).toContain("Recovering 2 pending event(s) from previous run");
    expect(await expectPaused()).toEqual(windows);
    expect(s.server.stdout).not.toContain(RESUME_LINE);

    // The waiting delivery is still claimed after the restart.
    const early = await s.deliver("pull_request_review", payload, first.deliveryId);
    expect(early.status, s.diagnostics()).toBe(409);
    expect(t.queued()).toHaveLength(2);
    t.expectNoLeaks();
  },
  180_000,
);

cliTest(
  "e2e-webhook-usage-limit-pause-drain: when a limit window ends each queued event runs exactly once",
  async () => {
    // Only codex's window is short, so the pause does not depend on codex
    // reporting its limit before claude-code's window ends.
    const t = await openGitHub({
      fallback: "limit-once",
      fallbackResetHint: "resets in 10 seconds",
    });
    const { s, stubs, payload } = t;

    const first = await s.deliver("pull_request_review", payload);
    expect(first.status, s.diagnostics()).toBe(200);
    await s.waitFor("the queue to pause", () => s.server.stderr.includes(PAUSE_LINE));
    const second = await s.deliver("issue_comment", secondComment(s));
    expect(second.status, s.diagnostics()).toBe(200);
    expect(t.queued(), s.diagnostics()).toEqual([PENDING, PENDING]);
    expect(agentInvocations(s.standalone.invocationsPath)).toEqual([]);
    t.expectUntouched();

    await s.waitFor(
      "both deliveries to settle",
      () => s.deliverySettled(first.deliveryId) && s.deliverySettled(second.deliveryId),
    );
    await s.waitFor("the queue to empty", () => t.queued().length === 0);
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(s.server.stdout).toContain(RESUME_LINE);
    expect(spawns(stubs), s.diagnostics()).toEqual({ claude: 1, codex: 3 });
    expect(agentInvocations(s.standalone.invocationsPath), s.diagnostics()).toEqual([
      { mode: "review", promptMarkers: ["E2EPROMPTMARKERFIRST"] },
      { mode: "no-change", promptMarkers: ["E2EPROMPTMARKERSECOND"] },
    ]);
    t.expectAddressedOnce();
    expect(runHarnessRows(s.server.queueDbPath)).toEqual([
      { status: "deferred", harness: "claude-code" },
      { status: "deferred", harness: "codex" },
      { status: "succeeded", harness: "codex" },
      { status: "succeeded", harness: "codex" },
    ]);
    t.expectNoLeaks();
  },
  180_000,
);

cliTest(
  "e2e-webhook-usage-limit-failover-gitlab: a usage-limited GitLab MR note is finished once by the next harness",
  async () => {
    let stubs!: FailoverStubs;
    const scenario = await openScenario(gitlab, {
      review: { body: "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING" },
      env: (root) => {
        const env: Record<string, string> = {};
        stubs = configureWebhookFailover(root, env);
        return env;
      },
    });
    const { gitBin, remote, forge, server } = scenario;
    await expectUnregisteredNoteIgnored(scenario);
    registerMergeRequest(scenario, 1, AGENT_BRANCH);
    const headBefore = revParse(gitBin, remote, AGENT_BRANCH);
    const payload = noteHook(forge.baseUrl, 1, "Please greet the reviewer.");

    const accepted = await deliver(scenario, "Note Hook", payload);
    expect(accepted.status, diagnostics(scenario)).toBe(200);
    await waitFor(scenario, "the delivery to settle", () =>
      deliverySettled(server.queueDbPath, accepted.webhookId),
    );
    await waitFor(
      scenario,
      "the queue to empty",
      () => queuedEventRows(server.queueDbPath).length === 0,
    );

    /** One run per harness, one fast-forward commit, one discussion reply. */
    const expectAddressedOnce = () => {
      expect(spawns(stubs), diagnostics(scenario)).toEqual({ claude: 1, codex: 1 });
      expect(agentInvocations(scenario.invocationsPath)).toEqual([{ mode: "review" }]);
      const headAfter = revParse(gitBin, remote, AGENT_BRANCH);
      expect(commitParents(gitBin, remote, headAfter)).toEqual([headBefore]);
      expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
      expect(forge.discussionReplies, diagnostics(scenario)).toHaveLength(1);
      expect(forge.mutations()).toHaveLength(1);
    };
    expectAddressedOnce();
    expect(server.stdout).toContain("failing over to codex");
    expect(runHarnessRows(server.queueDbPath)).toEqual([
      { status: "deferred", harness: "claude-code" },
      { status: "succeeded", harness: "codex" },
    ]);
    const health = await server.harnessHealth();
    expect(health.active).toBe("codex");
    expect(Object.keys(health.rateLimitedUntil)).toEqual(["claude-code"]);
    expect(health.rateLimitedUntil["claude-code"]).toBeGreaterThan(Date.now());

    const requestsBefore = forge.requests.length;
    const replay = await deliver(scenario, "Note Hook", payload, accepted.webhookId);
    expect(replay.status).toBe(200);
    expect(replay.body.message).toBe("Duplicate delivery");
    await Bun.sleep(QUIET_PERIOD_MS);
    expectAddressedOnce();
    expect(forge.requests.length).toBe(requestsBefore);
    expect(forge.unexpected).toEqual([]);
    expect(forge.authFailures).toEqual([]);
    expectNoSecretsInOutput(scenario);
  },
  180_000,
);
