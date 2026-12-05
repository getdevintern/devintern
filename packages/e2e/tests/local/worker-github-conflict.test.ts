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
 * Every scenario also asserts the product called no route the fake lacks.
 */

import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { cliPath } from "../../helpers/fixture-workspace";
import { checkedCommand } from "../../helpers/process";

const cliTest = test.skipIf(!existsSync(cliPath));

const BASE_GREETING = 'export const greeting = "Hello, base!";\n';
const MERGED_GREETING = 'export const greeting = "Hello, merged!";';

const cleanups: Array<{ label: string; run: () => Promise<void> }> = [];
afterEach(async () => {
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

/** Open PR #7 under `[workspace]` `toml`, then advance the base with a conflicting commit. */
async function conflictingPr(toml: string[]) {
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

  // Advance the base from the seed checkout (its `origin` is the bare remote).
  const git = (...args: string[]) =>
    checkedCommand(
      [
        Bun.which("git") ?? "git",
        "-c",
        "user.name=E2E",
        "-c",
        "user.email=e2e@example.com",
        ...args,
      ],
      worker.seed,
      worker.env,
    );
  writeFileSync(join(worker.seed, "src/greeting.ts"), BASE_GREETING);
  await git("add", "src/greeting.ts");
  await git("commit", "-m", "Base greeting");
  await git("push", "origin", worker.baseBranch);
  const baseAfter = fixture.remoteSha(worker.baseBranch)!;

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
    baseAfter,
    conflictRuns,
    noForcePush,
    quietPolls,
  };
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
