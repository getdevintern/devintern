/**
 * Standalone `devintern address-review <GitHub PR URL>` options, offline.
 *
 * Mirrors `cli-address-review.test.ts` (GitLab). The built CLI runs from the
 * seeded checkout against the loopback GitHub PR fake (reached through the
 * fetch preload) and a local bare repository, with the deterministic agent.
 * Covers `--no-push`, `--no-reply`, `--ci-feedback`, a stale and a current
 * `--expected-head`, and one outcome per comment of a review.
 */

import { AGENT_TEST_TIMEOUT_MS } from "../../helpers/process";
import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import {
  AGENT_BRANCH,
  agentInvocations,
  commitParents,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";

const cliTest = test.skipIf(!existsSync(cliPath));

const REVIEW_GREETING = 'export const greeting = "Hello, reviewer!";\n';
const CI_GREETING = 'export const greeting = "Hello, CI!";\n';
const STALE_SHA = "0".repeat(40);
/** `PR_HEAD_MOVED_EXIT_CODE` in packages/code/src/lib/worker/usage-limit-protocol.ts. */
const PR_HEAD_MOVED_EXIT_CODE = 5;

let scenario: GitHubStandaloneScenario | undefined;

afterEachCleanup(() => {
  scenario?.dispose();
  scenario = undefined;
});

/** Open the scenario with one inline reviewer comment; returns its prompt marker. */
async function openWithReview(): Promise<{
  s: GitHubStandaloneScenario;
  promptMarker: string;
  commentId: number;
}> {
  const promptMarker = `E2EPROMPTMARKER${randomBytes(6).toString("hex").toUpperCase()}`;
  scenario = new GitHubStandaloneScenario();
  await scenario.open();
  const review = scenario.github.addReview("CHANGES_REQUESTED", "Please address the inline note.");
  const { id: commentId } = scenario.github.addReviewComment(
    `Please greet the reviewer instead of the world. E2E_REVIEW_GREETING ${promptMarker}`,
    "src/greeting.ts",
    review,
  );
  return { s: scenario, promptMarker, commentId };
}

const remoteHead = (s: GitHubStandaloneScenario) => revParse(s.gitBin, s.remote, AGENT_BRANCH);

/** The fake saw no write: no reply, reaction, comment, label or merge. */
function expectNoGitHubWrites(s: GitHubStandaloneScenario): void {
  expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([]);
  expect(s.github.workerReplies()).toEqual([]);
  expect(s.github.reactions).toEqual([]);
}

function expectCleanFake(s: GitHubStandaloneScenario): void {
  expect(s.github.unexpectedRequests).toEqual([]);
}

cliTest(
  "address-review (GitHub): --no-push, stale and current --expected-head, then react",
  async () => {
    const { s, promptMarker, commentId } = await openWithReview();
    const url = s.github.prUrl;
    const headBefore = remoteHead(s);

    // --no-push: the agent runs, the commit stays local, nothing is written to GitHub.
    const noPush = await s.run(["address-review", url, "--no-push"]);
    expect(noPush.exitCode, s.output(noPush)).toBe(0);
    expect(noPush.stdout).toContain("Skipping push (--no-push flag)");
    expect(agentInvocations(s.invocationsPath)).toEqual([
      { mode: "review", promptMarkers: [promptMarker] },
    ]);
    expect(remoteHead(s)).toBe(headBefore);
    const localHead = revParse(s.gitBin, join(s.seed, ".git"), AGENT_BRANCH);
    expect(localHead).not.toBe(headBefore);
    expectNoGitHubWrites(s);

    // A stale --expected-head refuses before the agent or any push.
    const stale = await s.run(["address-review", url, "--expected-head", STALE_SHA]);
    expect(stale.exitCode, s.output(stale)).toBe(PR_HEAD_MOVED_EXIT_CODE);
    expect(agentInvocations(s.invocationsPath)).toHaveLength(1);
    expect(remoteHead(s)).toBe(headBefore);
    expectNoGitHubWrites(s);

    // The current head proceeds: fast-forward push and one reaction.
    const current = await s.run(["address-review", url, "--expected-head", headBefore]);
    expect(current.exitCode, s.output(current)).toBe(0);
    expect(agentInvocations(s.invocationsPath)).toHaveLength(2);
    const headAfter = remoteHead(s);
    expect(commitParents(s.gitBin, s.remote, headAfter)).toEqual([headBefore]);
    expect(showFile(s.gitBin, s.remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
    // GitHub acknowledges an addressed review comment with a reaction, not a reply.
    expect(s.github.reactions).toEqual([{ kind: "pulls", commentId, content: "hooray" }]);
    expect(s.github.workerReplies()).toEqual([]);
    expect(s.github.requests.filter((r) => r.method !== "GET")).toEqual([
      expect.objectContaining({
        method: "POST",
        path: `/repos/${s.github.slug}/pulls/comments/${commentId}/reactions`,
      }),
    ]);
    expectCleanFake(s);
    for (const result of [noPush, stale, current]) {
      expect(s.leaksToken(result)).toBe(false);
    }
  },
  300_000,
);

cliTest(
  "address-review (GitHub): one changed, one answered and one declined comment, handled once",
  async () => {
    scenario = new GitHubStandaloneScenario();
    const s = scenario;
    await s.open();
    const { github } = s;
    const review = github.addReview("CHANGES_REQUESTED", "");
    const add = (body: string) => github.addReviewComment(body, "src/greeting.ts", review).id;
    const changed = add("Greet the reviewer. E2E_REVIEW_GREETING");
    const question = add("Why a constant? E2E_REVIEW_QUESTION");
    const declined = add("Use a class. E2E_REVIEW_DECLINE");
    const run = () => s.run(["address-review", github.prUrl]);

    const first = await run();
    expect(first.exitCode, s.output(first)).toBe(0);
    expect(showFile(s.gitBin, s.remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
    expect(github.reactions).toEqual([{ kind: "pulls", commentId: changed, content: "hooray" }]);
    expect(github.workerReplies().map((reply) => [reply.in_reply_to_id, reply.body])).toEqual([
      [question, expect.stringContaining("No change made. E2E answer: see src/greeting.ts:1.")],
      [declined, expect.stringContaining("E2E reason: one constant is enough.")],
    ]);
    expect(github.comments).toEqual([]);

    // A later run finds nothing new: the worker's replies are not feedback.
    const writes = () => github.requests.filter((r) => r.method !== "GET").length;
    const writesBefore = writes();
    const head = remoteHead(s);
    const second = await run();
    expect(second.exitCode, s.output(second)).toBe(0);
    expect(agentInvocations(s.invocationsPath)).toHaveLength(1);
    expect(writes()).toBe(writesBefore);
    expect(remoteHead(s)).toBe(head);

    // A person's follow-up in the thread is answered there again.
    const followUp = github.addReviewComment(
      "And why exported? E2E_REVIEW_QUESTION",
      "src/greeting.ts",
      review,
    );
    followUp.in_reply_to_id = question;
    const third = await run();
    expect(third.exitCode, s.output(third)).toBe(0);
    expect(agentInvocations(s.invocationsPath)).toHaveLength(2);
    expect(github.workerReplies().map((reply) => reply.in_reply_to_id)).toEqual([
      question,
      declined,
      question,
    ]);
    expectCleanFake(s);
  },
  300_000,
);

cliTest(
  "address-review (GitHub): a follow-up that asks for a change after an answer gets its own reaction",
  async () => {
    scenario = new GitHubStandaloneScenario();
    const s = scenario;
    await s.open();
    const { github } = s;
    const review = github.addReview("CHANGES_REQUESTED", "");
    const add = (body: string) => github.addReviewComment(body, "src/greeting.ts", review);
    const { id: question } = add("Why the world? E2E_REVIEW_QUESTION");
    const run = () => s.run(["address-review", github.prUrl]);

    const first = await run();
    expect(first.exitCode, s.output(first)).toBe(0);
    expect(github.reactions).toEqual([]);
    expect(github.workerReplies().map((reply) => reply.in_reply_to_id)).toEqual([question]);

    const followUp = add("Ok, please greet the reviewer. E2E_REVIEW_GREETING");
    followUp.in_reply_to_id = question;
    const second = await run();
    expect(second.exitCode, s.output(second)).toBe(0);
    expect(showFile(s.gitBin, s.remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
    // The thread root was only answered, so the follow-up itself carries the 🎉.
    expect(github.reactions).toEqual([
      { kind: "pulls", commentId: followUp.id, content: "hooray" },
    ]);
    expect(github.workerReplies()).toHaveLength(1);
    expectCleanFake(s);
  },
  300_000,
);

cliTest(
  "address-review (GitHub) --no-reply pushes the fix without reacting",
  async () => {
    const { s, promptMarker } = await openWithReview();
    const headBefore = remoteHead(s);

    const result = await s.run(["address-review", s.github.prUrl, "--no-reply"]);
    expect(result.exitCode, s.output(result)).toBe(0);
    expect(result.stdout).toContain("Skipping marking comments (--no-reply flag)");
    expect(agentInvocations(s.invocationsPath)).toEqual([
      { mode: "review", promptMarkers: [promptMarker] },
    ]);
    expect(commitParents(s.gitBin, s.remote, remoteHead(s))).toEqual([headBefore]);
    expect(showFile(s.gitBin, s.remote, AGENT_BRANCH, "src/greeting.ts")).toBe(REVIEW_GREETING);
    expectNoGitHubWrites(s);
    expectCleanFake(s);
  },
  AGENT_TEST_TIMEOUT_MS,
);

cliTest(
  "address-review (GitHub) --ci-feedback fixes the failing check without a review reply",
  async () => {
    const checkMarker = `E2EPROMPTMARKERCHECK${randomBytes(6).toString("hex").toUpperCase()}`;
    const logMarker = `E2EPROMPTMARKERLOG${randomBytes(6).toString("hex").toUpperCase()}`;
    // The PR also has an open reviewer comment, so a reply would be possible.
    const { s } = await openWithReview();
    const url = s.github.prUrl;
    const headBefore = remoteHead(s);

    // Same shape the worker's CI failure watcher writes.
    const feedbackPath = join(s.root, "ci-feedback.json");
    writeFileSync(
      feedbackPath,
      JSON.stringify({
        repository: s.github.slug,
        prNumber: s.github.number,
        failures: [{ name: `unit-${checkMarker}`, conclusion: "failure" }],
        logs: `$ bun test\nE2E_CI_FIX_MARKER greeting assertion failed ${logMarker}\n`,
      }),
    );
    const repair = ["address-review", url, "--ci-feedback", feedbackPath];
    const ciInvocation = { mode: "ci", promptMarkers: [checkMarker, logMarker] };

    // A stale --expected-head refuses the CI repair before the agent or any push.
    const stale = await s.run([...repair, "--expected-head", STALE_SHA]);
    expect(stale.exitCode, s.output(stale)).toBe(PR_HEAD_MOVED_EXIT_CODE);
    expect(stale.stderr).toContain("refusing stale feedback");
    expect(agentInvocations(s.invocationsPath)).toEqual([]);
    expect(remoteHead(s)).toBe(headBefore);
    expectNoGitHubWrites(s);

    // --no-push: the repair is committed locally only.
    const noPush = await s.run([...repair, "--no-push"]);
    expect(noPush.exitCode, s.output(noPush)).toBe(0);
    expect(noPush.stdout).toContain("Skipping push (--no-push flag)");
    // The prompt carried the check name and log excerpt, not the review comment.
    expect(agentInvocations(s.invocationsPath)).toEqual([ciInvocation]);
    expect(remoteHead(s)).toBe(headBefore);
    expect(revParse(s.gitBin, join(s.seed, ".git"), AGENT_BRANCH)).not.toBe(headBefore);
    expectNoGitHubWrites(s);

    // The current head proceeds: a fast-forward push and nothing posted on the PR.
    const current = await s.run([...repair, "--expected-head", headBefore]);
    expect(current.exitCode, s.output(current)).toBe(0);
    expect(current.stdout).toContain("CI failure mode: fixing 1 failing check(s)");
    expect(current.stdout).toContain(`Successfully pushed a CI fix for PR #${s.github.number}`);
    expect(agentInvocations(s.invocationsPath)).toEqual([ciInvocation, ciInvocation]);
    expect(commitParents(s.gitBin, s.remote, remoteHead(s))).toEqual([headBefore]);
    expect(showFile(s.gitBin, s.remote, AGENT_BRANCH, "src/greeting.ts")).toBe(CI_GREETING);
    expectNoGitHubWrites(s);
    expectCleanFake(s);
    for (const result of [stale, noPush, current]) {
      expect(s.leaksToken(result)).toBe(false);
    }
    expect(s.filesContainingToken()).toEqual([]);
  },
  300_000,
);
