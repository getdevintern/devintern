/**
 * A real `devintern worker` resolves a merge conflict on its own GitHub PR,
 * fully offline.
 *
 * The worker runs an injected task, pushes `feature/<key>` to a local bare
 * remote and opens PR #7 on the loopback fake `providers/fake-github-worker-pulls.ts`,
 * which derives `mergeable` / `mergeable_state` from the bare remote. The test
 * then pushes a conflicting commit to the base branch, so the fake reports
 * `mergeable: false` / `dirty`. Depending on `[workspace].conflict_resolution`:
 *
 * - `auto`: exactly one conflict-resolution agent run merges the base, pushes
 *   without `--force`, and later polls do nothing more.
 * - `disabled`: the PR is left alone.
 * - `scheduled`: the conflict waits outside the window; an open window resolves it.
 *
 * Base churn (`auto`): a hook in the bare remote advances the base again while
 * the resolution is being pushed. The same run merges the new tip, and gives up
 * as `base-churn` when the base is still moving after three merge rounds.
 *
 * Every scenario also asserts the product called no route the fake lacks.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { cliPath } from "../../helpers/fixture-workspace";

const cliTest = test.skipIf(!existsSync(cliPath));

const BASE_GREETING = 'export const greeting = "Hello, base!";\n';
const MERGED_GREETING = 'export const greeting = "Hello, merged!";';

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

/**
 * Open PR #7 under `[workspace]` `toml`, then advance the base with a
 * conflicting commit. `churn` further conflicting base commits land one per
 * resolution push.
 */
async function conflictingPr(toml: string[], churn = 0) {
  const fixture = new GitHubOfflineWorker({
    workspaceToml: ["ci_failure_fix = false", ...toml],
    deriveMergeability: true,
    env: { WORKER_BASE_SYNC_QUIET_SECONDS: "1" },
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker, github } = fixture;
  const { branch, detail } = await fixture.openAgentPr();
  const headBefore = fixture.remoteSha(branch)!;

  // Build the conflicting base commits off-branch, arm the hook, and only then
  // publish the first one, so the worker cannot push before the hook exists.
  const bases: string[] = [];
  for (let i = 0; i <= churn; i++) {
    const content = i === 0 ? BASE_GREETING : `export const greeting = "Hello, base ${i}!";\n`;
    bases.push(
      await fixture.commitForBase("src/greeting.ts", content, `refs/e2e/base-${i}`, bases.at(-1)),
    );
  }
  if (churn > 0) fixture.advanceBaseOnPush(branch, bases.slice(1));
  const baseAfter = bases[0]!;
  fixture.setBaseTip(baseAfter);

  const conflictRuns = () => worker.agentInvocations().filter((i) => i.mode === "conflict").length;
  const noForcePush = () =>
    expect(
      fixture.gitLines().filter((l) => l.startsWith("push ") && /--force|\s-f\b/.test(l)),
      detail(),
    ).toEqual([]);
  /** Wait until the worker polled the fake a few more times. */
  const quietPolls = async () => {
    const before = github.requests.length;
    await Bun.sleep(5_000);
    expect(github.requests.length, detail()).toBeGreaterThan(before);
  };
  return {
    fixture,
    worker,
    github,
    branch,
    detail,
    headBefore,
    bases,
    baseAfter,
    conflictRuns,
    noForcePush,
    quietPolls,
  };
}

/** Run records of the automatic conflict resolutions the worker started. */
function conflictRunRecords(worker: GitHubOfflineWorker["worker"]) {
  return worker.runRecords().filter((r) => r.origin === "conflict_resolution");
}

/** Assert the PR branch got the base merged in by a fast-forward push. */
async function expectResolved(s: Awaited<ReturnType<typeof conflictingPr>>, headAfter: string) {
  const { worker, fixture, headBefore, baseAfter, branch } = s;
  expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(MERGED_GREETING);
  await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${headBefore} ${headAfter}`.quiet();
  await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${baseAfter} ${headAfter}`.quiet();
  // The base branch itself is untouched by the resolution.
  expect(fixture.remoteSha(worker.baseBranch)).toBe(baseAfter);
  s.noForcePush();
}

cliTest(
  "conflict_resolution = auto merges the advanced base into the PR once, without force",
  async () => {
    const s = await conflictingPr(['conflict_resolution = "auto"']);
    const { fixture, github, branch, detail, headBefore, conflictRuns } = s;
    const headAfter = await fixture.waitForBranchHead(branch, headBefore, 90_000);
    await expectResolved(s, headAfter);
    expect(conflictRuns(), detail()).toBe(1);

    // The fake now sees the merged head as clean; later polls start nothing.
    await s.quietPolls();
    expect(github.pr.mergeableState, detail()).toBe("clean");
    expect(conflictRuns(), detail()).toBe(1);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(s.worker.running, detail()).toBe(true);
  },
  240_000,
);

cliTest(
  "conflict_resolution = disabled leaves a conflicting PR alone",
  async () => {
    const s = await conflictingPr(['conflict_resolution = "disabled"']);
    const { fixture, github, branch, detail, headBefore, conflictRuns } = s;
    await s.quietPolls();
    await s.quietPolls();
    expect(github.pr.mergeableState, detail()).toBe("dirty");
    expect(conflictRuns(), detail()).toBe(0);
    expect(fixture.remoteSha(branch)).toBe(headBefore);
    expect(
      s.fixture.gitLines().filter((l) => l.startsWith("push ") && l.includes(branch)).length,
    ).toBe(1);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

/** Cron for 03:00 on the 1st of next month: never inside a test run. */
function farCron(): string {
  const next = (new Date().getMonth() + 1) % 12;
  return `0 3 1 ${next + 1} *`;
}

cliTest(
  "conflict_resolution = scheduled holds the conflict outside the window",
  async () => {
    const s = await conflictingPr([
      'conflict_resolution = "scheduled"',
      `conflict_resolution_cron = "${farCron()}"`,
    ]);
    const { fixture, github, branch, detail, headBefore, conflictRuns } = s;
    await s.quietPolls();
    await s.quietPolls();
    expect(github.pr.mergeableState, detail()).toBe("dirty");
    expect(conflictRuns(), detail()).toBe(0);
    expect(fixture.remoteSha(branch)).toBe(headBefore);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

cliTest(
  "conflict_resolution = scheduled resolves the conflict once its window opens",
  async () => {
    const s = await conflictingPr([
      'conflict_resolution = "scheduled"',
      'conflict_resolution_cron = "* * * * *"',
    ]);
    const { fixture, github, branch, detail, headBefore, conflictRuns } = s;
    const headAfter = await fixture.waitForBranchHead(branch, headBefore, 150_000);
    await expectResolved(s, headAfter);
    expect(conflictRuns(), detail()).toBe(1);
    await s.quietPolls();
    expect(conflictRuns(), detail()).toBe(1);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  300_000,
);

cliTest(
  "a base that advances during the resolution push is merged again by the same run",
  async () => {
    const s = await conflictingPr(['conflict_resolution = "auto"'], 1);
    const { fixture, worker, github, branch, detail, headBefore, bases, conflictRuns } = s;
    const [firstBase, secondBase] = bases as [string, string];

    await worker.waitFor(
      "the second merge round to settle",
      () => (worker.logs.includes("verified conflict-free on the PR") ? true : undefined),
      150_000,
    );
    const headAfter = fixture.remoteSha(branch)!;
    expect(worker.logs, detail()).toContain(
      `${worker.baseBranch} advanced (${firstBase.slice(0, 7)} → ${secondBase.slice(0, 7)}) ` +
        "while the provider still reports conflicts; merging the new tip (round 2/3)",
    );
    expect(fixture.remoteSha(worker.baseBranch)).toBe(secondBase);
    for (const ancestor of [headBefore, firstBase, secondBase]) {
      await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${ancestor} ${headAfter}`.quiet();
    }
    s.noForcePush();

    await s.quietPolls();
    expect(github.pr.mergeableState, detail()).toBe("clean");
    // Two agent turns (one per round) inside a single conflict-resolution run.
    expect(conflictRuns(), detail()).toBe(2);
    expect(conflictRunRecords(worker), detail()).toHaveLength(1);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  300_000,
);

cliTest(
  "a base that keeps advancing past three merge rounds fails the run as base churn",
  async () => {
    const s = await conflictingPr(['conflict_resolution = "auto"'], 3);
    const { fixture, worker, github, branch, detail, bases, conflictRuns } = s;

    await worker.waitFor(
      "the base-churn failure comment",
      () => (github.comments.some((c) => c.body.includes("kept advancing")) ? true : undefined),
      200_000,
    );
    await worker.waitFor(
      "the failed run record",
      () => (conflictRunRecords(worker)[0]?.finished_at ? true : undefined),
      30_000,
    );
    expect(worker.logs, detail()).toContain("merging the new tip (round 3/3)");
    expect(conflictRuns(), detail()).toBe(3);
    const [record] = conflictRunRecords(worker);
    expect(record?.status, detail()).toBe("failed");
    expect(record?.outcome_class, detail()).toBe("environment");
    expect(record?.outcome_reason, detail()).toContain("still conflicting after 3 merge rounds");
    // The last merge stays on the branch; the base moved once more after it.
    await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${bases[2]!} ${branch}`.quiet();
    expect(fixture.remoteSha(worker.baseBranch)).toBe(bases[3]!);
    s.noForcePush();
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  360_000,
);
