/**
 * Review runs that rewrite the published PR branch, through `webhook serve`.
 *
 * Same scenario as `webhook-github-review.test.ts`, with PR #7 on a `feature/`
 * branch (only those may be rewritten). The deterministic agent amends the head
 * commit or rebases onto an updated base, and the run must replace the branch
 * with a lease naming the commit it started from. A commit pushed to the branch
 * while the agent runs must survive.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { BOT_MENTION, GitHubWebhookScenario } from "../../helpers/github-webhook-scenario";
import {
  BASE_BRANCH,
  advanceAgentBranch,
  agentInvocations,
  commitParents,
  isAncestor,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

const PR_BRANCH = "feature/e2e-greeting";
const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';
/** `--force` without a lease, `-f`, or a `+refspec`. */
const BARE_FORCE = /--force(\s|$)|\s-f(\s|$)|\s\+\S/;

let scenario: GitHubWebhookScenario | undefined;
const gateDirs: string[] = [];

afterEachCleanup(async () => {
  const open = scenario;
  scenario = undefined;
  try {
    await open?.dispose();
  } finally {
    for (const dir of gateDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  }
});

async function open(env?: Record<string, string>): Promise<GitHubWebhookScenario> {
  scenario = new GitHubWebhookScenario();
  await scenario.open({ prBranch: PR_BRANCH, env });
  return scenario;
}

const head = (s: GitHubWebhookScenario, branch = PR_BRANCH) =>
  revParse(s.standalone.gitBin, s.standalone.remote, branch);

/** Submit a `changes_requested` review whose inline comment carries `directive`, and deliver it. */
async function requestChanges(s: GitHubWebhookScenario, directive: string) {
  const review = s.github.addReview("CHANGES_REQUESTED", `${BOT_MENTION} please address this`);
  const comment = s.github.addReviewComment(
    `Please greet the reviewer. E2E_REVIEW_GREETING ${directive}`,
    "src/greeting.ts",
    review,
  );
  const delivery = await s.deliver("pull_request_review", s.reviewPayload({ reviewId: review.id }));
  expect(delivery.status, s.diagnostics()).toBe(200);
  expect(delivery.body.message).toBe("Review processing started");
  return { comment, delivery };
}

/**
 * The branch was replaced with a lease on `startSha`, the run succeeded, and
 * the comment got its usual `hooray` reaction and no other GitHub write.
 */
async function expectLeasedRewrite(
  s: GitHubWebhookScenario,
  startSha: string,
  { comment, delivery }: Awaited<ReturnType<typeof requestChanges>>,
): Promise<string> {
  await s.waitFor("the delivery to settle", () => s.deliverySettled(delivery.deliveryId));
  expect(agentInvocations(s.standalone.invocationsPath), s.diagnostics()).toEqual([
    { mode: "review" },
  ]);

  const headAfter = head(s);
  const { gitBin, remote } = s.standalone;
  expect(headAfter, s.diagnostics()).not.toBe(startSha);
  expect(isAncestor(gitBin, remote, startSha, headAfter)).toBe(false);
  expect(showFile(gitBin, remote, PR_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);

  expect(s.pushLines(), s.diagnostics()).toEqual([
    `push --force-with-lease=refs/heads/${PR_BRANCH}:${startSha} origin HEAD:refs/heads/${PR_BRANCH}`,
  ]);
  expect(s.gitLines().filter((line) => BARE_FORCE.test(line) && /\bpush\b/.test(line))).toEqual([]);

  expect(s.runs()).toEqual([expect.objectContaining({ status: "succeeded" })]);
  expect(s.github.reactions).toEqual([{ kind: "pulls", commentId: comment.id, content: "hooray" }]);
  expect(s.github.requests.filter((r) => r.method !== "GET")).toHaveLength(1);
  expect(s.github.unexpectedRequests).toEqual([]);
  expect(s.queuedEventStatuses()).toEqual([]);
  expect(s.secretsInOutput()).toEqual([]);
  expect(s.secretsInFiles()).toEqual([]);
  return headAfter;
}

cliTest(
  "a review run that amends the PR branch replaces it with a lease",
  async () => {
    const s = await open();
    const startSha = head(s);
    const baseBefore = head(s, BASE_BRANCH);

    const request = await requestChanges(s, "E2E_REVIEW_AMEND");
    const headAfter = await expectLeasedRewrite(s, startSha, request);

    // Amended, not stacked: the new commit sits where the old head sat.
    const { gitBin, remote } = s.standalone;
    expect(commitParents(gitBin, remote, headAfter)).toEqual(
      commitParents(gitBin, remote, startSha),
    );
    expect(head(s, BASE_BRANCH)).toBe(baseBefore);
  },
  180_000,
);

cliTest(
  "a review run that rebases onto an updated base replaces the PR branch with a lease",
  async () => {
    const s = await open({ E2E_REVIEW_REBASE_ONTO: BASE_BRANCH });
    const startSha = head(s);
    const newBase = await advanceAgentBranch(s.standalone, "BASE_NOTE.md", BASE_BRANCH);

    const request = await requestChanges(s, "E2E_REVIEW_REBASE");
    const headAfter = await expectLeasedRewrite(s, startSha, request);

    const { gitBin, remote } = s.standalone;
    expect(isAncestor(gitBin, remote, newBase, headAfter)).toBe(true);
    expect(head(s, BASE_BRANCH)).toBe(newBase);
  },
  180_000,
);

cliTest(
  "a commit pushed to the PR branch during a review run blocks the rewrite",
  async () => {
    // The agent waits on this gate, so the push lands after the run recorded
    // its lease and before the agent amends.
    const gateDir = mkdtempSync(join(tmpdir(), "devintern-e2e-gate-"));
    const gate = join(gateDir, "open");
    gateDirs.push(gateDir);
    const s = await open({ E2E_AGENT_GATE: gate });
    const startSha = head(s);

    const { delivery } = await requestChanges(s, "E2E_REVIEW_AMEND");
    await s.waitFor(
      "the agent to start",
      () => agentInvocations(s.standalone.invocationsPath).length === 1,
    );
    const humanSha = await advanceAgentBranch(s.standalone, "HUMAN.md", PR_BRANCH);
    writeFileSync(gate, "");
    await s.waitFor("the delivery to settle", () => s.deliverySettled(delivery.deliveryId));

    const { gitBin, remote } = s.standalone;
    expect(head(s), s.diagnostics()).toBe(humanSha);
    expect(commitParents(gitBin, remote, humanSha)).toEqual([startSha]);
    expect(showFile(gitBin, remote, PR_BRANCH, "HUMAN.md")).toBe("Advanced head: HUMAN.md\n");

    // Only a plain push, which Git rejects as non-fast-forward. No force of any kind.
    expect(s.pushLines(), s.diagnostics()).toEqual([
      `push origin refs/heads/${PR_BRANCH}:refs/heads/${PR_BRANCH}`,
    ]);

    expect(s.runs()).toEqual([
      {
        status: "failed",
        outcome_reason: "Failed to publish review changes",
        failure_stage: "publish",
      },
    ]);
    expect(`${s.server.stdout}\n${s.server.stderr}`).toContain(
      "Push rejected - branch diverged from remote",
    );
    // Nothing is posted to the PR, and the delivery is settled rather than retried.
    expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
    expect(s.github.reactions).toEqual([]);
    expect(s.github.unexpectedRequests).toEqual([]);
    expect(s.queuedEventStatuses()).toEqual([]);
    expect(s.secretsInOutput()).toEqual([]);
    expect(s.secretsInFiles()).toEqual([]);
  },
  180_000,
);
