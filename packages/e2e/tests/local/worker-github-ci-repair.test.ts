/**
 * A real `devintern worker` repairs CI failures on its own GitHub PR, fully
 * offline.
 *
 * The worker runs an injected task, pushes `feature/<key>` to a local bare
 * remote and opens PR #7 on the loopback fake `providers/fake-github-worker-pulls.ts`.
 * The test then marks the PR head failing the way GitHub reports it: a failed
 * commit status, or a failed Actions workflow run with a failed job and log.
 * With `ci_failure_fix = true` the worker starts one CI-fix agent run,
 * fast-forwards the PR branch and does not repeat the run on later polls. With
 * `CI_FIX_MAX_ATTEMPTS=2` a fix whose new head also fails ends in exactly one
 * "could not fix" PR comment. With `ci_failure_fix = false` nothing runs.
 * Every scenario also asserts the product called no route the fake lacks.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { cliPath } from "../../helpers/fixture-workspace";

const cliTest = test.skipIf(!existsSync(cliPath));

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

async function openPr(ciFailureFix: boolean, env: Record<string, string> = {}) {
  const fixture = new GitHubOfflineWorker({
    workspaceToml: [`ci_failure_fix = ${ciFailureFix}`],
    env,
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  // Inert until a test creates the file: the next agent run then fails once.
  fixture.worker.env.E2E_FAIL_ONCE_FILE = join(fixture.worker.root, "fail-next-agent");
  const { branch, detail } = await fixture.openAgentPr();
  const { worker, github } = fixture;
  expect(worker.agentInvocations(), detail()).toEqual([{ mode: "implement" }]);
  const ciRuns = () => worker.agentInvocations().filter((i) => i.mode === "ci").length;
  const marker = () => `E2E_CI_FIX_MARKER_${crypto.randomUUID()}`;
  const noForcePush = () =>
    expect(
      fixture.gitLines().filter((l) => l.startsWith("push ") && /--force|\s-f\b/.test(l)),
      detail(),
    ).toEqual([]);
  return { fixture, worker, github, branch, detail, ciRuns, marker, noForcePush };
}

/** Wait until the worker polled the fake a few more times, to prove a quiet period. */
async function quietPolls(github: { requests: unknown[] }, detail: () => string) {
  const before = github.requests.length;
  await Bun.sleep(5_000);
  expect(github.requests.length, detail()).toBeGreaterThan(before);
}

cliTest(
  "a failed commit status on the PR head starts one CI fix that fast-forwards the branch",
  async () => {
    const { fixture, worker, github, branch, detail, ciRuns, marker, noForcePush } =
      await openPr(true);
    const headBefore = fixture.remoteSha(branch)!;
    github.failCommitStatus(headBefore, marker());

    const headAfter = await fixture.waitForBranchHead(branch, headBefore);
    expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
      'export const greeting = "Hello, CI!";',
    );
    await worker.waitForOutput(/CI fix pushed/, 30_000, "the CI fix push log");
    await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${headBefore} ${headAfter}`.quiet();
    noForcePush();
    expect(ciRuns(), detail()).toBe(1);

    // The new head is green (no failure marked on it) and the old failure is handled.
    await quietPolls(github, detail);
    expect(ciRuns(), detail()).toBe(1);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.comments.filter((c) => c.body.includes("could not fix"))).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "a failed Actions workflow run on the PR head is repaired once, using its job log",
  async () => {
    const { fixture, worker, github, branch, detail, ciRuns, marker, noForcePush } =
      await openPr(true);
    const headBefore = fixture.remoteSha(branch)!;
    github.failWorkflowRun(headBefore, "build", `error: ${marker()} expected Hello, CI!`);

    const headAfter = await fixture.waitForBranchHead(branch, headBefore);
    await worker.waitForOutput(/CI fix pushed/, 30_000, "the CI fix push log");
    expect(ciRuns(), detail()).toBe(1);
    noForcePush();
    // The run list, its jobs and the failed job's log were all read.
    const paths = github.requests.map((r) => r.path);
    expect(
      paths.some((p) => p.endsWith("/actions/runs")),
      detail(),
    ).toBe(true);
    expect(
      paths.some((p) => /\/actions\/runs\/\d+\/jobs$/.test(p)),
      detail(),
    ).toBe(true);
    expect(
      paths.some((p) => /\/actions\/jobs\/\d+\/logs$/.test(p)),
      detail(),
    ).toBe(true);

    await quietPolls(github, detail);
    expect(ciRuns(), detail()).toBe(1);
    expect(fixture.remoteSha(branch)).toBe(headAfter);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

cliTest(
  "a fix whose new head also fails exhausts CI_FIX_MAX_ATTEMPTS with one 'could not fix' comment",
  async () => {
    const { fixture, worker, github, branch, detail, ciRuns, marker, noForcePush } = await openPr(
      true,
      { CI_FIX_MAX_ATTEMPTS: "2" },
    );
    const headBefore = fixture.remoteSha(branch)!;
    github.failCommitStatus(headBefore, marker());
    const repaired = await fixture.waitForBranchHead(branch, headBefore);
    await worker.waitForOutput(/CI fix pushed \(attempt 1\/2\)/, 30_000, "the first CI fix");
    expect(ciRuns()).toBe(1);

    // The new head fails too, and the next fix attempt fails deterministically.
    await Bun.write(join(worker.root, "fail-next-agent"), "fail\n");
    const second = marker();
    github.failCommitStatus(repaired, second);
    await worker.waitFor(
      "the 'could not fix' comment",
      () => github.comments.find((c) => c.body.includes("could not fix")),
      90_000,
    );
    const escalation = github.comments.find((c) => c.body.includes("could not fix"))!;
    expect(escalation.body).toContain("after 2 attempt(s)");
    expect(escalation.body).toContain(second);
    expect(ciRuns(), detail()).toBe(2);

    // Another failure on the escalated head spends no budget and posts nothing more.
    github.failCommitStatus(repaired, marker());
    await quietPolls(github, detail);
    expect(ciRuns(), detail()).toBe(2);
    expect(fixture.remoteSha(branch)).toBe(repaired);
    expect(github.comments.filter((c) => c.body.includes("could not fix"))).toHaveLength(1);
    noForcePush();
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  240_000,
);

cliTest(
  "ci_failure_fix = false leaves a failing PR head alone",
  async () => {
    const { fixture, worker, github, branch, detail, ciRuns, marker } = await openPr(false);
    const head = fixture.remoteSha(branch)!;
    github.failCommitStatus(head, marker());
    github.failWorkflowRun(head, "build", `error: ${marker()}`);
    await quietPolls(github, detail);
    await quietPolls(github, detail);
    expect(ciRuns(), detail()).toBe(0);
    expect(worker.agentInvocations()).toEqual([{ mode: "implement" }]);
    expect(fixture.remoteSha(branch)).toBe(head);
    expect(github.comments).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  120_000,
);
