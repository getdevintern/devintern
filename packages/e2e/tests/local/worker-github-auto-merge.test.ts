/**
 * The worker's auto-merge watcher (`[workspace].auto_merge = true`) on its own
 * GitHub PR, fully offline.
 *
 * The worker opens PR #7 on the loopback fake `providers/fake-github-worker-pulls.ts`
 * (see `worker-github-review-polling.test.ts` for the wiring). With
 * `auto_merge_review = false` no agent review runs, so only a PR whose changes
 * all match `auto_merge_safe_paths` can merge. `WORKER_AUTO_MERGE_QUIET_SECONDS`
 * is 1, so the watcher evaluates the head almost at once and spawns
 * `devintern auto-merge <pr> --expected-head <sha>`.
 *
 * The positive case asserts the `PUT .../merge` body (evaluated head `sha`,
 * configured method) and the merged label. The negative controls (a failing
 * check run, a deny-path hit) assert no merge, the review label, and a status
 * comment. Every case asserts the product called no route the fake lacks.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import type { GitHubOfflineWorkerOptions } from "../../helpers/github-offline-worker";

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

const BASE_TOML = ["auto_merge = true", "auto_merge_review = false"];

/** Run one injected task to a PR under `toml`, with `prepareFake` applied first. */
async function openPr(
  toml: string[],
  prepareFake: (fixture: GitHubOfflineWorker) => void = () => {},
  options: GitHubOfflineWorkerOptions = {},
) {
  const fixture = new GitHubOfflineWorker({
    autoMergeToml: [...BASE_TOML, ...toml],
    env: { WORKER_AUTO_MERGE_QUIET_SECONDS: "1" },
    ...options,
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  prepareFake(fixture);
  const { worker, github } = fixture;
  const detail = () =>
    `${worker.tail()}\nrequests: ${JSON.stringify(github.requests.slice(-25))}\nunexpected: ${JSON.stringify(github.unexpectedRequests)}`;
  const task = await worker.addTask({
    title: "Expand the greeting",
    body: "Change the greeting to Hello, world! and run bun test.",
  });
  worker.start();
  await worker.waitForReady();
  const { task: settled } = await worker.waitForSettled(task.id);
  expect(settled.status, detail()).toBe("done");
  expect(github.created?.head, detail()).toBe(`feature/${task.task_key}`);
  return { fixture, worker, github, detail };
}

cliTest(
  "merges the worker's own safe PR with the evaluated head and labels it",
  async () => {
    const { worker, github, detail } = await openPr(['auto_merge_safe_paths = ["src/**"]']);
    await worker.waitFor("the merge", () => (github.merged ? true : undefined), 90_000);

    const merges = github.writes("PUT", "/merge");
    expect(merges, detail()).toHaveLength(1);
    expect(merges[0]!.body, detail()).toMatchObject({
      sha: github.pr.headSha,
      merge_method: "squash",
    });
    await worker.waitFor(
      "the merged label",
      () => (github.labels.includes("auto-merged") ? true : undefined),
      30_000,
    );
    expect(github.labels).not.toContain("needs-human-review");
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "holds a worker PR with a failing check: no merge, review label, status comment",
  async () => {
    const { worker, github, detail } = await openPr(['auto_merge_safe_paths = ["src/**"]'], (f) => {
      f.github.pr.checkRuns = [{ name: "ci", status: "completed", conclusion: "failure" }];
      f.github.pr.mergeableState = "unstable";
    });
    await worker.waitFor(
      "the review label",
      () => (github.labels.includes("needs-human-review") ? true : undefined),
      90_000,
    );
    expect(github.comments.length, detail()).toBeGreaterThan(0);
    await Bun.sleep(3_000);
    expect(github.writes("PUT", "/merge"), detail()).toEqual([]);
    expect(github.merged).toBe(false);
    expect(github.labels).not.toContain("auto-merged");
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

cliTest(
  "holds a worker PR that touches a deny path: no merge, review label, path named",
  async () => {
    const { worker, github, detail } = await openPr([
      'auto_merge_safe_paths = ["src/**"]',
      'auto_merge_deny_paths = ["src/greeting.ts"]',
    ]);
    await worker.waitFor(
      "the review label",
      () => (github.labels.includes("needs-human-review") ? true : undefined),
      90_000,
    );
    expect(github.comments.map((c) => c.body).join("\n"), detail()).toContain("src/greeting.ts");
    await Bun.sleep(3_000);
    expect(github.writes("PUT", "/merge"), detail()).toEqual([]);
    expect(github.merged).toBe(false);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  180_000,
);

const SAFE = ['auto_merge_safe_paths = ["src/**"]'];

/** Runs the worker has recorded (`worker runs --json`), oldest rows included. */
async function recordedRuns(worker: GitHubOfflineWorker["worker"]) {
  const result = await worker.runCli(["worker", "runs", "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
  const { runs } = JSON.parse(result.stdout) as {
    runs: Array<{ taskKey: string; status: string; outcomeReason?: string; origin?: string }>;
  };
  return runs;
}

cliTest(
  "GitHub refusing the merge with 405 holds the PR: no label, no 'process died', no retry loop",
  async () => {
    const { worker, github, detail } = await openPr(SAFE, (f) => {
      f.github.mergeResponses = [
        {
          status: 405,
          body: {
            message: "Pull Request is not mergeable",
            documentation_url: "https://docs.github.com/rest/pulls/pulls#merge-a-pull-request",
          },
        },
      ];
    });
    await worker.waitFor(
      "the merge attempt",
      () => (github.writes("PUT", "/merge").length > 0 ? true : undefined),
      90_000,
    );
    // Observed: a 405 is a "waiting" outcome (retried after a long backoff),
    // not a failure, so it is not kept as a failed run.
    await worker.waitForOutput(
      /GitHub refused the merge: .*Pull Request is not mergeable/,
      30_000,
      "the refusal to be reported with GitHub's message",
    );
    await Bun.sleep(4_000);
    expect(github.writes("PUT", "/merge"), detail()).toHaveLength(1);
    expect(github.merged).toBe(false);
    expect(github.labels, detail()).not.toContain("auto-merged");
    expect(worker.tail()).not.toContain("task process died");
    expect(
      (await recordedRuns(worker)).filter((r) => r.status === "failed"),
      detail(),
    ).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "a merge GitHub rejects with 422 is recorded as the run's error, not 'task process died'",
  async () => {
    const { worker, github, detail } = await openPr(SAFE, (f) => {
      f.github.mergeResponses = [
        {
          status: 422,
          body: { message: "Merge commits are not allowed on this repository." },
        },
      ];
    });
    await worker.waitFor(
      "the merge attempt",
      () => (github.writes("PUT", "/merge").length > 0 ? true : undefined),
      90_000,
    );
    let failed: Awaited<ReturnType<typeof recordedRuns>>[number] | undefined;
    for (const deadline = Date.now() + 30_000; !failed && Date.now() < deadline;) {
      failed = (await recordedRuns(worker)).find((r) => r.status === "failed");
      if (!failed) await Bun.sleep(500);
    }
    expect(failed, detail()).toBeDefined();
    const reason = JSON.stringify(failed);
    expect(reason, detail()).toContain("Merge commits are not allowed");
    expect(reason).not.toContain("task process died");
    expect(github.merged).toBe(false);
    expect(github.labels, detail()).not.toContain("auto-merged");
    await Bun.sleep(3_000);
    // The retry waits out a multi-minute backoff: one PUT so far.
    expect(github.writes("PUT", "/merge"), detail()).toHaveLength(1);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);

cliTest(
  "a PR head that moves before the merge (409) is not merged stale and not labeled merged",
  async () => {
    const newHead = "b".repeat(40);
    const { worker, github, detail } = await openPr(SAFE, (f) => {
      f.github.moveHeadOnNextMerge = newHead;
    });
    await worker.waitFor(
      "the merge attempt",
      () => (github.writes("PUT", "/merge").length > 0 ? true : undefined),
      90_000,
    );
    await worker.waitForOutput(/PR head moved before the merge/, 30_000, "the 409 to be reported");
    await Bun.sleep(4_000);

    // The one PUT carried the head the watcher evaluated (not the moved one)
    // and GitHub rejected it: nothing merged against a stale head.
    const merges = github.writes("PUT", "/merge");
    expect(merges, detail()).toHaveLength(1);
    const staleSha = (merges[0]!.body as { sha: string }).sha;
    expect(staleSha, detail()).toMatch(/^[0-9a-f]{40}$/);
    expect(staleSha).not.toBe(newHead);
    expect(merges[0]!.status).toBe(409);
    expect(github.merged).toBe(false);
    expect(github.labels, detail()).not.toContain("auto-merged");
    expect(worker.tail()).not.toContain("task process died");
    // A head-moved "waiting" is not a failure, so no failed run is recorded.
    expect(
      (await recordedRuns(worker)).filter((r) => r.status === "failed"),
      detail(),
    ).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expect(worker.running, detail()).toBe(true);
  },
  180_000,
);
