/**
 * A GitHub review in `webhook serve` whose agent is refused by the provider's
 * network (HTTP 403), offline.
 *
 * claude-code is a shell stub that ends like Claude Code does on a refused
 * network. With a fallback the review must be finished once by codex; without
 * one it must stay queued, uncharged, and run once after a restart with a
 * working agent. The 5-minute cooldown is never waited out.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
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
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";
import {
  configureWebhookFailover,
  createProviderBlockedStub,
  invocationCount,
} from "../../helpers/harness-stubs";
import type { FailoverStubs } from "../../helpers/harness-stubs";
import { queuedEventRows, runHarnessRows } from "../../helpers/webhook-server";

const cliTest = test.skipIf(!existsSync(cliPath));

let scenario: GitHubWebhookScenario | undefined;

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  await open?.dispose();
});

/** Scenario with a refused claude-code (codex works), and one review delivered. */
async function deliverReview(chain: "claude-code" | "claude-code,codex") {
  const s = (scenario = new GitHubWebhookScenario());
  let stubs!: FailoverStubs;
  await s.open({
    prepare: () => {
      const { root, env } = s.standalone;
      stubs = configureWebhookFailover(root, env, {
        primaryStub: ({ dir, invocations }) =>
          createProviderBlockedStub(dir, "claude-code-blocked.sh", invocations),
      });
      env.AGENT_HARNESS = chain;
    },
  });
  const { gitBin, remote, invocationsPath } = s.standalone;
  const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
  const comment = s.github.addReviewComment(
    "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING",
    "src/greeting.ts",
    review,
  );
  const head = () => revParse(gitBin, remote, AGENT_BRANCH);
  const headBefore = head();
  const payload = s.reviewPayload({ reviewId: review.id });
  const accepted = await s.deliver("pull_request_review", payload);
  expect(accepted.status, s.diagnostics()).toBe(200);
  return {
    s,
    stubs,
    payload,
    deliveryId: accepted.deliveryId,
    queued: () => queuedEventRows(s.server.queueDbPath),
    settled: () => s.deliverySettled(accepted.deliveryId),
    spawns: () => ({
      claude: invocationCount(stubs.primaryInvocations),
      codex: invocationCount(stubs.fallbackInvocations),
    }),
    /** The review ran once: one fast-forward push and one reaction on the comment. */
    expectAddressedOnce() {
      expect(agentInvocations(invocationsPath)).toEqual([{ mode: "review" }]);
      expect(commitParents(gitBin, remote, head()), s.diagnostics()).toEqual([headBefore]);
      expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, reviewer!";\n',
      );
      expect(s.pushLines(), s.diagnostics()).toHaveLength(1);
      expect(s.pushLines()[0]).not.toMatch(/--force|\s-f(\s|$)|\+refs/);
      expect(s.github.requests.filter((r) => r.method !== "GET")).toHaveLength(1);
      expect(s.github.reactions).toEqual([
        { kind: "pulls", commentId: comment.id, content: "hooray" },
      ]);
    },
    /** The branch is as it was and nothing was written to GitHub. */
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

cliTest(
  "e2e-webhook-provider-network-block: a review refused on claude-code is finished once by codex",
  async () => {
    const t = await deliverReview("claude-code,codex");
    const { s } = t;
    await s.waitFor("the delivery to settle", t.settled);
    await s.waitFor("the queue to empty", () => t.queued().length === 0);

    expect(t.spawns(), s.diagnostics()).toEqual({ claude: 1, codex: 1 });
    t.expectAddressedOnce();
    expect(runHarnessRows(s.server.queueDbPath)).toEqual([
      { status: "deferred", harness: "claude-code" },
      { status: "succeeded", harness: "codex" },
    ]);
    const health = await s.server.harnessHealth();
    expect(health.active).toBe("codex");
    // A refused network is not a usage limit.
    expect(health.rateLimitedUntil).toEqual({});

    const replay = await s.deliver("pull_request_review", t.payload, t.deliveryId);
    expect(replay.body.message).toBe("Duplicate delivery");
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(t.spawns()).toEqual({ claude: 1, codex: 1 });
    t.expectAddressedOnce();
    t.expectNoLeaks();
  },
  180_000,
);

cliTest(
  "e2e-webhook-provider-network-block: with no fallback the review waits and runs once after a restart",
  async () => {
    const t = await deliverReview("claude-code");
    const { s, stubs } = t;
    const retryLine = /refused the network.*Retrying this event at (\d{4}-\d\d-\d\dT[\d:.]+Z)/;
    await s.waitFor("the retry notice", () => retryLine.test(s.server.stderr));

    const retryAt = Date.parse(retryLine.exec(s.server.stderr)![1]!);
    expect(retryAt, s.diagnostics()).toBeGreaterThan(Date.now());
    expect(s.server.stderr).toMatch(/check your VPN, proxy or region/i);
    await Bun.sleep(QUIET_PERIOD_MS);
    // Pending with its attempt given back, so the refusal did not use one up.
    expect(t.queued(), s.diagnostics()).toEqual([{ status: "pending", attempts: 0 }]);
    expect(t.settled()).toBe(false);
    expect(t.spawns()).toEqual({ claude: 1, codex: 0 });
    expect(s.runs().map((run) => run.status)).toEqual(["deferred"]);
    t.expectUntouched();
    expect((await fetch(`${s.server.baseUrl}/health`)).status).toBe(200);
    const early = await s.deliver("pull_request_review", t.payload, t.deliveryId);
    expect(early.status, s.diagnostics()).toBe(409);
    t.expectNoLeaks();

    // The codex stub hands over to the fixture agent: use it as a working claude-code.
    s.standalone.env.CLAUDE_CODE_CLI_PATH = join(stubs.dir, "codex-delegate.sh");
    await s.restartServer();
    expect(s.server.stdout).toContain("Recovering 1 pending event(s) from previous run");
    await s.waitFor("the delivery to settle", t.settled);
    await s.waitFor("the queue to empty", () => t.queued().length === 0);
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(t.spawns(), s.diagnostics()).toEqual({ claude: 1, codex: 1 });
    t.expectAddressedOnce();
    expect(runHarnessRows(s.server.queueDbPath)).toEqual([
      { status: "deferred", harness: "claude-code" },
      { status: "succeeded", harness: "claude-code" },
    ]);
    const late = await s.deliver("pull_request_review", t.payload, t.deliveryId);
    expect(late.body.message).toBe("Duplicate delivery");
    t.expectNoLeaks();
  },
  180_000,
);
