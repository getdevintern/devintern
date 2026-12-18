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
