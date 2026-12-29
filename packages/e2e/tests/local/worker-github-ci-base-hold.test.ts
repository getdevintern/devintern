/**
 * CI repair while the base branch itself is failing, fully offline.
 *
 * The worker opens two agent PRs. Their CI fails with the failure the base
 * branch has, so no repair agent may run. Once the base is fixed, both branches
 * get it merged in; one PR then passes, the other fails for a reason of its own
 * and is repaired as usual.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { singleJson, waitForSettledRun } from "../../helpers/worker-cli-state";
import { FakeGitHubBaseCi } from "../../providers/fake-github-base-ci";

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<() => Promise<void>> = [];
afterEachCleanup(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch((error: Error) => console.error(`Cleanup failed: ${error.message}`));
  }
});

const BASE_FAILURE = "##[error]src/shared.ts:1004:2: File has too many lines (1004).";

cliTest(
  "PRs that fail like their base wait for it, then move on with the fixed base merged in",
  async () => {
    const fixture = new GitHubOfflineWorker({
      createFake: (bare, base) => new FakeGitHubBaseCi(bare, base),
      deriveMergeability: true,
      workspaceToml: ["ci_failure_fix = true"],
      env: { WORKER_BASE_SYNC_QUIET_SECONDS: "0" },
    });
    cleanups.push(() => fixture.dispose());
    await fixture.setup();
    const { worker } = fixture;
    const github = fixture.github as FakeGitHubBaseCi;
    const detail = () => fixture.detail();

    const keys: string[] = [];
    // Different files, so neither PR conflicts; the CI-repair agent needs the greeting.
    for (const [title, body] of [
      ["Add alpha", "Add a file for alpha. E2ESTACKFILEALPHA"],
      ["Expand the greeting", "Change the greeting to Hello, world! and run bun test."],
    ] as const) {
      const added = await worker.runAdd(["--title", title, "--body", body, "--json"]);
      expect(added.exitCode, added.stderr).toBe(0);
      keys.push(singleJson<{ taskKey: string }>(added).taskKey);
    }
    worker.start();
    await worker.waitForReady();
    const prs = await Promise.all(
      keys.map(async (key) => {
        const [run] = await waitForSettledRun(worker, key, 1, 120_000);
        expect(run!.status, detail()).toBe("succeeded");
        const branch = `feature/${key}`;
        const pr = await worker.waitFor(`PR for ${key}`, () => github.prForHead(branch), 30_000);
        return { pr, branch, head: fixture.remoteSha(branch)! };
      }),
    );
    const ciRuns = () => worker.agentInvocations().filter((i) => i.mode === "ci").length;
    const polls = (sha: string, count: number) => {
      const target = github.runReads(sha) + count;
      return worker.waitFor(
        `${count} more CI polls of ${sha.slice(0, 7)}`,
        () => (github.runReads(sha) >= target ? true : undefined),
        90_000,
      );
    };

    // The base breaks, and with it both PRs.
    const redBase = fixture.remoteSha(worker.baseBranch)!;
    github.report(redBase, "failure", BASE_FAILURE);
    for (const { head } of prs) github.report(head, "failure", BASE_FAILURE);
    const heldLines = () => worker.logs.split("also fails on the base branch").length - 1;
    await worker.waitFor("both holds", () => (heldLines() >= 2 ? true : undefined), 90_000);
    await Promise.all(prs.map(({ head }) => polls(head, 4)));
    expect(heldLines(), detail()).toBe(2);
    expect(worker.logs).toContain(
      `CI also fails on the base branch ${worker.baseBranch} @ ${redBase.slice(0, 7)}`,
    );
    expect(ciRuns(), detail()).toBe(0);
    for (const { branch, head } of prs) expect(fixture.remoteSha(branch), detail()).toBe(head);

    // The fix lands; its own CI has to pass before the PRs move.
    const fixed = await fixture.commitForBase("shared.txt", "fixed\n", "refs/e2e/fixed");
    github.report(fixed, null);
    fixture.setBaseTip(fixed);
    await polls(fixed, 4);
    for (const { branch, head } of prs) expect(fixture.remoteSha(branch), detail()).toBe(head);
    github.report(fixed, "success");

    const merged = await Promise.all(
      prs.map(({ branch, head }) => fixture.waitForBranchHead(branch, head, 120_000)),
    );
    for (const head of merged) {
      await Bun.$`git --git-dir=${worker.remote} merge-base --is-ancestor ${fixed} ${head}`.quiet();
    }
    expect(ciRuns(), detail()).toBe(0);
    expect(worker.agentInvocations().filter((i) => i.mode === "conflict")).toEqual([]);

    // One PR is green on the fixed base, the other has a failure of its own.
    github.report(merged[0]!, "success");
    github.report(merged[1]!, "failure", "##[error]E2E_CI_FIX_MARKER own failure");
    const repaired = await fixture.waitForBranchHead(prs[1]!.branch, merged[1], 120_000);
    github.report(repaired, "success");
    await polls(repaired, 2);
    expect(ciRuns(), detail()).toBe(1);
    expect(fixture.remoteSha(prs[0]!.branch), detail()).toBe(merged[0]!);
    for (const { pr } of prs) {
      expect(
        pr.comments.filter((c) => c.body.includes("base branch")),
        detail(),
      ).toEqual([]);
    }
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  400_000,
);
