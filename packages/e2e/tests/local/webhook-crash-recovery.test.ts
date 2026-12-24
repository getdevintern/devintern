/**
 * `webhook serve` killed in the middle of a review run, offline.
 *
 * The agent is held open on a gate file, then the server and all its
 * descendants get SIGKILL. A new server on the same checkout and queue database
 * must replay the delivery exactly once: claimed while it runs (a redelivery
 * gets 409), recorded as handled afterwards, and never replayed again. GitHub
 * recovers the queued review itself; GitLab goes through the per-target
 * recovery path and the `address-review` child process.
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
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
  restartScenarioServer,
  revParse,
  showFile,
  waitFor,
} from "../../helpers/gitlab-webhook-scenario";
import type { ScenarioOwner } from "../../helpers/gitlab-webhook-scenario";
import { queuedEventRows } from "../../helpers/webhook-server";

const cliTest = test.skipIf(!existsSync(cliPath));

const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';
const RECOVERY_LINE = "Recovering 1 pending event(s) from previous run";

let github: GitHubWebhookScenario | undefined;
const gitlab: ScenarioOwner = {};

afterEachCleanup(async () => {
  const open = github;
  github = undefined;
  // A failed test can leave the agent held on its gate: take the whole tree down.
  try {
    await open?.server?.crash();
  } finally {
    await open?.dispose();
  }
  try {
    await gitlab.server?.crash();
  } finally {
    await cleanupScenario(gitlab);
  }
});

cliTest(
  "a GitHub review cut off by a crash is replayed once and then stays handled",
  async () => {
    const s = (github = new GitHubWebhookScenario());
    let gate = "";
    await s.open({
      prepare: () => {
        gate = join(s.standalone.root, "agent-gate");
        s.standalone.env.E2E_AGENT_GATE = gate;
      },
    });
    const { gitBin, remote, invocationsPath } = s.standalone;
    const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
    const comment = s.github.addReviewComment(
      "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING",
      "src/greeting.ts",
      review,
    );
    const headBefore = revParse(gitBin, remote, AGENT_BRANCH);
    const payload = s.reviewPayload({ reviewId: review.id });
    const invocations = () => agentInvocations(invocationsPath).map((entry) => entry.mode);
    const queued = () => queuedEventRows(s.server.queueDbPath);

    const accepted = await s.deliver("pull_request_review", payload);
    expect(accepted.status, s.diagnostics()).toBe(200);
    await s.waitFor("the first agent run", () => invocations().length === 1);
    // The server and, at least, the detached agent.
    expect((await s.server.crash()).length).toBeGreaterThan(1);
    expect(queued()).toEqual([{ status: "processing", attempts: 1 }]);
    expect(s.deliverySettled(accepted.deliveryId)).toBe(false);
    expect(revParse(gitBin, remote, AGENT_BRANCH)).toBe(headBefore);
    expect(s.secretsInOutput()).toEqual([]);

    await s.restartServer();
    await s.waitFor("the recovered agent run", () => invocations().length === 2);
    expect(s.server.stdout).toContain(RECOVERY_LINE);
    const early = await s.deliver("pull_request_review", payload, accepted.deliveryId);
    expect(early.status, s.diagnostics()).toBe(409);
    expect(early.body.message).toBe("Delivery already in progress");
    expect(queued()).toEqual([{ status: "processing", attempts: 2 }]);

    writeFileSync(gate, "");
    await s.waitFor("the delivery to settle", () => s.deliverySettled(accepted.deliveryId));
    await s.waitFor("the queue to empty", () => queued().length === 0);
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(invocations(), s.diagnostics()).toEqual(["review", "review"]);
    const headAfter = revParse(gitBin, remote, AGENT_BRANCH);
    expect(commitParents(gitBin, remote, headAfter)).toEqual([headBefore]);
    expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
    expect(s.pushLines(), s.diagnostics()).toHaveLength(1);
    expect(s.pushLines()[0]).not.toMatch(/--force|\s-f(\s|$)|\+refs|--no-verify/);
    expect(s.github.reactions).toEqual([
      { kind: "pulls", commentId: comment.id, content: "hooray" },
    ]);

    const late = await s.deliver("pull_request_review", payload, accepted.deliveryId);
    expect(late.status).toBe(200);
    expect(late.body.message).toBe("Duplicate delivery");
    expect(s.secretsInOutput()).toEqual([]);

    await s.restartServer();
    const afterRestart = await s.deliver("pull_request_review", payload, accepted.deliveryId);
    expect(afterRestart.body.message).toBe("Duplicate delivery");
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(s.server.stdout).not.toContain("Recovering");
    expect(invocations()).toHaveLength(2);
    expect(s.pushLines()).toHaveLength(1);
    expect(revParse(gitBin, remote, AGENT_BRANCH)).toBe(headAfter);
    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
  },
  180_000,
);

cliTest(
  "a GitLab MR note cut off by a crash is replayed once, with one push and one reply",
  async () => {
    let gate = "";
    const scenario = await openScenario(gitlab, {
      review: { body: "Please greet the reviewer instead of the world. E2E_REVIEW_GREETING" },
      env: (root) => {
        gate = join(root, "agent-gate");
        return { E2E_AGENT_GATE: gate };
      },
    });
    const { gitBin, remote, invocationsPath, forge } = scenario;
    await expectUnregisteredNoteIgnored(scenario);
    registerMergeRequest(scenario, 1, AGENT_BRANCH);
    const headBefore = revParse(gitBin, remote, AGENT_BRANCH);
    const payload = noteHook(forge.baseUrl, 1, "Please greet the reviewer.");
    const invocations = () => agentInvocations(invocationsPath).map((entry) => entry.mode);
    const queued = () => queuedEventRows(scenario.server.queueDbPath);
    const settled = (id: string) => deliverySettled(scenario.server.queueDbPath, id);

    const accepted = await deliver(scenario, "Note Hook", payload);
    expect(accepted.status, diagnostics(scenario)).toBe(200);
    await waitFor(scenario, "the first agent run", () => invocations().length === 1);
    // The server, its `address-review` child and the agent.
    expect((await scenario.server.crash()).length).toBeGreaterThan(2);
    expect(queued()).toEqual([{ status: "processing", attempts: 1 }]);
    expect(settled(accepted.webhookId)).toBe(false);
    expect(revParse(gitBin, remote, AGENT_BRANCH)).toBe(headBefore);
    expect(forge.discussionReplies).toEqual([]);
    expectNoSecretsInOutput(scenario);

    await restartScenarioServer(gitlab, scenario);
    await waitFor(scenario, "the recovered agent run", () => invocations().length === 2);
    expect(scenario.server.stdout).toContain(RECOVERY_LINE);
    const early = await deliver(scenario, "Note Hook", payload, accepted.webhookId);
    expect(early.status, diagnostics(scenario)).toBe(409);
    expect(early.body.message).toBe("Delivery already in progress");
    expect(queued()).toEqual([{ status: "processing", attempts: 2 }]);

    writeFileSync(gate, "");
    await waitFor(scenario, "the delivery to settle", () => settled(accepted.webhookId));
    await waitFor(scenario, "the queue to empty", () => queued().length === 0);
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(invocations(), diagnostics(scenario)).toEqual(["review", "review"]);
    const headAfter = revParse(gitBin, remote, AGENT_BRANCH);
    expect(commitParents(gitBin, remote, headAfter)).toEqual([headBefore]);
    expect(showFile(gitBin, remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
    expect(forge.discussionReplies, diagnostics(scenario)).toHaveLength(1);
    expect(forge.mutations()).toHaveLength(1);
    expectNoSecretsInOutput(scenario);

    await restartScenarioServer(gitlab, scenario);
    const forgeBefore = forge.requests.length;
    const late = await deliver(scenario, "Note Hook", payload, accepted.webhookId);
    expect(late.status).toBe(200);
    expect(late.body.message).toBe("Duplicate delivery");
    await Bun.sleep(QUIET_PERIOD_MS);
    expect(scenario.server.stdout).not.toContain("Recovering");
    expect(invocations()).toHaveLength(2);
    expect(forge.requests.length).toBe(forgeBefore);
    expect(revParse(gitBin, remote, AGENT_BRANCH)).toBe(headAfter);
    expect(forge.unexpected).toEqual([]);
    expect(forge.authFailures).toEqual([]);
    expectNoSecretsInOutput(scenario);
  },
  180_000,
);
