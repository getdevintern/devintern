/**
 * Signed GitHub `issue_comment` deliveries that mention the bot, against the
 * built CLI's `webhook serve` (see `helpers/github-webhook-scenario.ts`).
 *
 * The payload carries no head branch, so the server must fetch the PR first. A
 * commenter with push access gets one agent run; without it nothing happens,
 * and a failing permission lookup never runs the agent. On a merged or closed
 * PR the mention gets one reply and no run.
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
  REVIEWER_LOGIN,
} from "../../helpers/github-webhook-scenario";
import type { GitHubDelivery } from "../../helpers/github-webhook-scenario";
import {
  AGENT_BRANCH,
  BASE_BRANCH,
  agentInvocations,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';
const CLOSED_MARKER = "<!-- devintern:closed-pr-mention -->";

let scenario: GitHubWebhookScenario | undefined;

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  await open?.dispose();
});

async function open(env?: Record<string, string>): Promise<GitHubWebhookScenario> {
  scenario = new GitHubWebhookScenario();
  await scenario.open({ env });
  return scenario;
}

const branchHead = (s: GitHubWebhookScenario, branch = AGENT_BRANCH) =>
  revParse(s.standalone.gitBin, s.standalone.remote, branch);

const invocations = (s: GitHubWebhookScenario) => agentInvocations(s.standalone.invocationsPath);

const githubWrites = (s: GitHubWebhookScenario) =>
  s.github.requests.filter((r) => r.method !== "GET");

/** A comment asking the fake agent for its review edit, with a unique prompt marker. */
function mention(): { body: string; marker: string } {
  const marker = `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
  return {
    body: `${BOT_MENTION} please greet the reviewer. E2E_REVIEW_GREETING ${marker}`,
    marker,
  };
}

/** Deliver a comment and require the server to accept it for processing. */
async function accept(
  s: GitHubWebhookScenario,
  payload: unknown,
  deliveryId?: string,
): Promise<GitHubDelivery> {
  const delivery = await s.deliver("issue_comment", payload, deliveryId);
  expect(delivery.status, s.diagnostics()).toBe(200);
  expect(delivery.body.message, s.diagnostics()).toBe("Comment processing started");
  return delivery;
}

const settled = (s: GitHubWebhookScenario, delivery: GitHubDelivery) =>
  s.waitFor("the delivery to settle", () => s.deliverySettled(delivery.deliveryId));

async function expectDuplicate(
  s: GitHubWebhookScenario,
  payload: unknown,
  delivery: GitHubDelivery,
): Promise<void> {
  const requestsBefore = s.github.requests.length;
  const replay = await s.deliver("issue_comment", payload, delivery.deliveryId);
  expect(replay.status).toBe(200);
  expect(replay.body.message).toBe("Duplicate delivery");
  await Bun.sleep(QUIET_PERIOD_MS);
  expect(s.github.requests.length).toBe(requestsBefore);
}

/** The agent ran once on `marker` and only the PR head branch fast-forwarded. */
function expectOneFix(
  s: GitHubWebhookScenario,
  marker: string,
  before: { head: string; base: string },
): void {
  const { gitBin, remote } = s.standalone;
  expect(invocations(s), s.diagnostics()).toEqual([{ mode: "review", promptMarkers: [marker] }]);
  expect(commitParents(gitBin, remote, branchHead(s))).toEqual([before.head]);
  expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
  expect(branchHead(s, BASE_BRANCH)).toBe(before.base);
  const pushes = s.pushLines();
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toContain(AGENT_BRANCH);
  expect(pushes[0]).not.toMatch(/--force|\s-f(\s|$)|\+|--force-with-lease/);
}

function expectNothingRan(s: GitHubWebhookScenario, head: string): void {
  expect(invocations(s), s.diagnostics()).toEqual([]);
  expect(branchHead(s)).toBe(head);
  expect(s.pushLines()).toEqual([]);
  expect(s.github.reactions).toEqual([]);
}

cliTest(
  "signed GitHub PR comment mentioning the bot runs the agent once and pushes the fix",
  async () => {
    const s = await open();
    const { body, marker } = mention();
    const before = { head: branchHead(s), base: branchHead(s, BASE_BRANCH) };
    const payload = s.issueCommentPayload(body);

    const delivery = await accept(s, payload);
    expect(delivery.body.eventId).toBeString();
    await settled(s, delivery);

    expectOneFix(s, marker, before);
    // The head branch is not in the payload: it was read from the PR.
    expect(s.github.requests.map((r) => r.path)).toContain(
      `/repos/${s.github.slug}/pulls/${s.github.number}`,
    );
    expect(s.github.permissionProbes).toEqual([REVIEWER_LOGIN]);
    // No inline comment to react to, and no reply.
    expect(githubWrites(s)).toEqual([]);
    expect(s.queuedEventStatuses()).toEqual([]);

    await expectDuplicate(s, payload, delivery);
    expect(invocations(s)).toHaveLength(1);
    expect(s.pushLines()).toHaveLength(1);

    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
    expect(s.secretsInFiles()).toEqual([]);
  },
  180_000,
);

cliTest(
  "GitHub mention by a user without push access starts nothing",
  async () => {
    const s = await open();
    const before = { head: branchHead(s), base: branchHead(s, BASE_BRANCH) };
    s.github.readOnlyLogins.add(REVIEWER_LOGIN);

    const denied = await accept(s, s.issueCommentPayload(mention().body));
    await settled(s, denied);
    await Bun.sleep(QUIET_PERIOD_MS);

    expectNothingRan(s, before.head);
    expect(s.github.permissionProbes).toEqual([REVIEWER_LOGIN]);
    expect(githubWrites(s)).toEqual([]);
    expect(s.queuedEventStatuses()).toEqual([]);

    // Control: the same commenter with write access does start a run.
    s.github.readOnlyLogins.clear();
    const { body, marker } = mention();
    await settled(s, await accept(s, s.issueCommentPayload(body)));
    expectOneFix(s, marker, before);

    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);

cliTest(
  "GitHub mention never runs the agent while the permission lookup fails",
  async () => {
    // No in-client backoff: the 502 reaches the webhook queue at once.
    const s = await open({ DEVINTERN_FETCH_MAX_RETRIES: "0" });
    const before = { head: branchHead(s), base: branchHead(s, BASE_BRANCH) };
    s.github.permissionStatus.set(REVIEWER_LOGIN, 502);
    const { body, marker } = mention();
    const payload = s.issueCommentPayload(body);

    const failed = await accept(s, payload);
    await s.waitFor(
      "the failed lookup to return the event to the queue",
      () => s.github.permissionProbes.length > 0 && s.queuedEventStatuses().join() === "pending",
    );
    await Bun.sleep(QUIET_PERIOD_MS);

    expectNothingRan(s, before.head);
    expect(githubWrites(s)).toEqual([]);
    // Not acknowledged as handled, so a redelivery can still run it.
    expect(s.deliverySettled(failed.deliveryId)).toBe(false);

    s.github.permissionStatus.clear();
    await settled(s, await accept(s, payload, failed.deliveryId));
    expectOneFix(s, marker, before);
    expect(s.queuedEventStatuses()).toEqual([]);

    // The redelivery replaced the first attempt's row: a restart replays nothing.
    const probes = s.github.permissionProbes.length;
    await s.restartServer();
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(s.github.permissionProbes).toHaveLength(probes);
    expectOneFix(s, marker, before);

    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);

cliTest(
  "GitHub mention on a merged or closed PR gets one reply and no run",
  async () => {
    const s = await open();
    const head = branchHead(s);
    const base = branchHead(s, BASE_BRANCH);
    const closedPayload = () => {
      const payload = s.issueCommentPayload(mention().body);
      (payload.issue as { state: string }).state = "closed";
      return payload;
    };

    // Control first: without push access there is no reply at all.
    s.github.pullState = "merged";
    s.github.readOnlyLogins.add(REVIEWER_LOGIN);
    await settled(s, await accept(s, closedPayload()));
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(s.github.permissionProbes).toEqual([REVIEWER_LOGIN]);
    expect(githubWrites(s)).toEqual([]);
    s.github.readOnlyLogins.clear();

    for (const state of ["merged", "closed"] as const) {
      s.github.pullState = state;
      const repliesBefore = s.github.comments.length;
      const payload = closedPayload();
      const delivery = await accept(s, payload);
      await settled(s, delivery);
      await expectDuplicate(s, payload, delivery);

      const replies = s.github.comments.slice(repliesBefore);
      expect(replies, s.diagnostics()).toHaveLength(1);
      expect(replies[0]!.body).toContain(`This PR is already ${state}`);
      expect(replies[0]!.body).toContain(CLOSED_MARKER);
    }

    expectNothingRan(s, head);
    expect(branchHead(s, BASE_BRANCH)).toBe(base);
    expect(githubWrites(s).map((r) => `${r.method} ${r.path}`)).toEqual(
      Array(2).fill(`POST /repos/${s.github.slug}/issues/${s.github.number}/comments`),
    );
    expect(s.queuedEventStatuses()).toEqual([]);
    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);
