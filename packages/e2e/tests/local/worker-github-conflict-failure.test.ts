/**
 * The failure path of a real `devintern worker` resolving a merge conflict on
 * its own GitHub PR, fully offline: an agent that does not resolve the conflict
 * (nothing reaches the PR but a comment), the retry backoff and the attempt
 * budget (`WEBHOOK_MAX_RETRIES`), and GitHub still computing mergeability.
 *
 * `worker-github-conflict.test.ts` covers the success path and base churn. The
 * wiring and the checks shared by the tests are in
 * `helpers/github-conflict-failure.ts`.
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubConflictFailure } from "../../helpers/github-conflict-failure";

const cliTest = test.skipIf(!existsSync(cliPath));

const MERGED_GREETING = 'export const greeting = "Hello, merged!";';
/** The wait before the first retry of a failed attempt. */
const FIRST_BACKOFF_MS = 30_000;
const HOUR_MS = 3_600_000;

let active: GitHubConflictFailure | undefined;
afterEachCleanup(async () => {
  const fixture = active;
  active = undefined;
  await fixture?.dispose();
});

function scenario(env?: Record<string, string>): GitHubConflictFailure {
  active = new GitHubConflictFailure(env);
  return active;
}

/** The PR branch was only ever extended, and never with a conflict marker. */
function expectSafePushes(s: GitHubConflictFailure, count: number) {
  expect(s.pushes(), s.detail()).toHaveLength(count);
  expect(s.forcedPushes(), s.detail()).toEqual([]);
  expect(s.forceCommands(), s.detail()).toEqual([]);
  expect(s.commitsWithMarkers(), s.detail()).toEqual([]);
}

/** The PR head holds the agent's resolution on top of `head`, with `base` merged in. */
async function expectResolved(s: GitHubConflictFailure, head: string, base: string) {
  const { worker } = s;
  expect(await worker.branchFile(s.branch, "src/greeting.ts")).toBe(MERGED_GREETING);
  for (const ancestor of [head, base]) {
    await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${ancestor} ${s.head()}`.quiet();
  }
  expect(s.offline.remoteSha(worker.baseBranch)).toBe(base);
}

for (const { outcome, reason } of [
  { outcome: "unresolved", reason: "agent left unresolved conflicts" },
  { outcome: "staged-markers", reason: "agent left conflict markers in src/greeting.ts" },
  { outcome: "fail", reason: "agent run failed" },
] as const) {
  cliTest(
    `a conflict turn that ends "${outcome}" pushes nothing, fails the run and comments on the PR`,
    async () => {
      const s = scenario();
      const gate = join(s.worker.root, "conflict-gate");
      Object.assign(s.worker.env, {
        E2E_AGENT_GATE: gate,
        E2E_AGENT_GATE_MARKER: "# Resolve Merge Conflicts",
      });
      await s.openPr(outcome);
      const headBefore = s.head();
      const baseTip = await s.conflictBase();

      // Hold the agent mid-merge: the check below can see an unfinished merge.
      await s.worker.waitFor("the conflict turn", () => s.agentTurns() || undefined, 60_000);
      expect(s.unfinishedMerges(), s.detail()).toHaveLength(1);
      writeFileSync(gate, "");

      const run = await s.finishedRun(1);
      expect(run.status, s.detail()).toBe("failed");
      expect(run.outcome_class, s.detail()).toBe("agent");
      expect(run.outcome_reason, s.detail()).toContain(reason);
      expect(s.head()).toBe(headBefore);
      expectSafePushes(s, 1);
      expect(s.unfinishedMerges(), s.detail()).toEqual([]);

      expect(s.github.comments, s.detail()).toHaveLength(1);
      const comment = s.github.comments[0]!.body;
      expect(comment).toContain("attempted to resolve this branch's merge conflicts");
      expect(comment).toContain(`\`${s.worker.baseBranch}\``);
      expect(comment).toContain(reason);
      expect(comment).toContain("manual resolution needed");

      // The failed merge does not get in the way of the next run on the same head.
      s.setAgent("resolve");
      s.moveClockTo(run.started_at + FIRST_BACKOFF_MS + 5_000);
      const retry = await s.finishedRun(2);
      expect(retry.status, s.detail()).toBe("succeeded");
      expect(retry.attempt, s.detail()).toBe(2);
      await expectResolved(s, headBefore, baseTip);
      expectSafePushes(s, 2);
      expect(s.unfinishedMerges(), s.detail()).toEqual([]);
      expect(s.violations(), s.detail()).toEqual([]);
    },
    360_000,
  );
}

cliTest(
  "failed attempts wait out the backoff, stop at the budget, and a new PR commit starts afresh",
  async () => {
    const s = scenario({ WEBHOOK_MAX_RETRIES: "2" });
    await s.openPr("unresolved");
    const headBefore = s.head();
    const baseTip = await s.conflictBase();

    const first = await s.finishedRun(1);
    // Inside the backoff the worker keeps polling the conflicting PR, and waits.
    await s.polls(4, first.started_at + FIRST_BACKOFF_MS - 5_000);
    expect(s.github.pr.mergeableState, s.detail()).toBe("dirty");
    expect(s.agentTurns(), s.detail()).toBe(1);
    expect(s.runs(), s.detail()).toHaveLength(1);

    s.moveClockTo(first.started_at + FIRST_BACKOFF_MS + 1_000);
    const second = await s.finishedRun(2);
    expect(second.started_at - first.started_at).toBeGreaterThanOrEqual(FIRST_BACKOFF_MS);
    expect([first, second].map((run) => [run.status, run.attempt])).toEqual([
      ["failed", 1],
      ["failed", 2],
    ]);

    // The budget is spent. Hours past any backoff, with an unmoved base, nothing runs.
    s.moveClockTo(second.started_at + 5 * HOUR_MS);
    await s.polls(12);
    expect(s.github.pr.mergeableState, s.detail()).toBe("dirty");
    expect(s.agentTurns(), s.detail()).toBe(2);
    expect(s.runs(), s.detail()).toHaveLength(2);
    expect(s.head()).toBe(headBefore);
    expectSafePushes(s, 1);
    // One comment per failed attempt, and none from the polls after giving up.
    expect(s.github.comments, s.detail()).toHaveLength(2);
    for (const { body } of s.github.comments) expect(body).toContain("manual resolution needed");

    // A new commit on the PR is a fresh event with its own attempts.
    s.setAgent("resolve");
    const humanHead = await s.pushHumanCommit();
    const third = await s.finishedRun(3);
    expect([third.status, third.attempt], s.detail()).toEqual(["succeeded", 1]);
    await expectResolved(s, humanHead, baseTip);
    await s.polls(4);
    expect(s.github.pr.mergeableState, s.detail()).toBe("clean");
    expect(s.agentTurns(), s.detail()).toBe(3);
    expect(s.runs(), s.detail()).toHaveLength(3);
    // The first delivery, the person's commit, and the one resolution.
    expectSafePushes(s, 3);
    expect(s.github.comments, s.detail()).toHaveLength(3);
    expect(s.github.comments[2]!.body).toContain("devintern resolved them");
    expect(s.violations(), s.detail()).toEqual([]);
  },
  420_000,
);

cliTest(
  "a PR whose mergeability GitHub is still computing waits, then is resolved once",
  async () => {
    const s = scenario();
    await s.openPr("resolve");
    const { github } = s;
    const headBefore = s.head();
    github.mergeabilityPending = true;
    const baseTip = await s.conflictBase();

    const answer = await fetch(`${github.url}/repos/${github.slug}/pulls/${github.number}`, {
      headers: { authorization: `Bearer ${github.token}` },
    });
    expect(await answer.json()).toMatchObject({
      mergeable: null,
      mergeable_state: "unknown",
      head: { sha: headBefore },
      base: { sha: baseTip },
    });
    await s.polls(6);
    expect(s.agentTurns(), s.detail()).toBe(0);
    expect(s.runs(), s.detail()).toEqual([]);
    expect(s.events(), s.detail()).toEqual([]);
    expect(github.comments, s.detail()).toEqual([]);
    expect(s.head()).toBe(headBefore);

    // The verdict for the same head arrives.
    github.mergeabilityPending = false;
    const run = await s.finishedRun(1);
    expect(run.status, s.detail()).toBe("succeeded");
    await expectResolved(s, headBefore, baseTip);
    await s.polls(4);
    expect(github.pr.mergeableState, s.detail()).toBe("clean");
    expect(s.agentTurns(), s.detail()).toBe(1);
    expect(s.runs(), s.detail()).toHaveLength(1);
    expect(s.events().map((event) => event.status)).toEqual(["completed"]);
    expectSafePushes(s, 2);
    expect(s.violations(), s.detail()).toEqual([]);
  },
  300_000,
);
