/**
 * Stacked and merge-waiting dependencies of delegated tasks on a GitHub repo,
 * fully offline (`docs/code/delegation-dependencies.md`, "Modes: merged and
 * stacked").
 *
 * The worker's remote is `https://github.com/e2e-org/fixture.git`, mapped onto
 * a local bare repository by the git wrapper, and the multi-PR fake
 * `providers/fake-github-stacked-pulls.ts` answers `https://api.github.com`.
 * No `dependency_mode` is configured, so GitHub's default (stacked) applies.
 * Each task's prompt carries `E2ESTACKFILE<TOKEN>`, which makes the fake agent
 * add its own file, so a branch stacked on another task's branch still gets a
 * distinct commit. `WORKER_STACKED_PRS_INTERVAL_SECONDS` is 5 (the minimum).
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  addStackTask as add,
  ownCommits,
  pushCommit,
  queuedItem as queued,
  startStackedWorker,
  registerCleanups,
  waitForPr,
} from "../../helpers/stacked-worker";
import type { Started } from "../../helpers/stacked-worker";
import { cliQueue, cliRuns, pollCli } from "../../helpers/worker-cli-state";
import type { GitHubOfflineWorker } from "../../helpers/github-offline-worker";

const cliTest = test.skipIf(!existsSync(cliPath));
const cleanups = registerCleanups();
const startWorker = () => startStackedWorker(cleanups);

/** Task A (queued before the worker starts), then B after it; start the worker. */
async function queueChain(started: Started, bExtra: string[]) {
  const a = await add(started, "ALPHA");
  const b = await add(started, "BRAVO", ["--after", a.taskKey, ...bExtra]);
  started.worker.start();
  await started.worker.waitForReady();
  return { a, b };
}

cliTest(
  "--stack: the dependent starts while A's PR is open, branches from A, and opens a stacked PR",
  async () => {
    const started = await startWorker();
    const { fixture, worker, detail } = started;
    const a = await add(started, "ALPHA");
    const b = await add(started, "BRAVO", ["--stack", "--after", a.taskKey]);
    expect(b.dependsOn).toEqual([a.taskKey]);
    expect(b.dependencyMode, b.json).toBe("stacked");
    worker.start();
    await worker.waitForReady();

    const aPr = await waitForPr(started, a.taskKey);
    expect(aPr.base).toBe(worker.baseBranch);
    const bPr = await waitForPr(started, b.taskKey);

    // A's PR is still open; B started anyway and is stacked on A's branch.
    expect(aPr.state, detail()).toBe("open");
    expect(bPr.base, detail()).toBe(`feature/${a.taskKey}`);
    expect(bPr.body, detail()).toContain(`Stacked on [#${aPr.number}]`);
    expect(bPr.body).toContain(`(\`feature/${a.taskKey}\`, task ${a.taskKey})`);
    // Branched from A: B's branch contains A's commit plus its own.
    const own = ownCommits(started, `feature/${b.taskKey}`, worker.baseBranch);
    expect(own.length, own.join("\n")).toBeGreaterThanOrEqual(2);
    const onlyB = ownCommits(started, `feature/${b.taskKey}`, `feature/${a.taskKey}`);
    expect(onlyB.length).toBeGreaterThanOrEqual(1);
    expect(onlyB.length).toBeLessThan(own.length);
    expect(fixture.github.unexpectedRequests, detail()).toEqual([]);
  },
  240_000,
);

cliTest(
  "stacked default without a flag: GitHub repos stack, and A merging retargets and rebases B",
  async () => {
    const started = await startWorker();
    const { worker, github, detail } = started;
    const { a, b } = await queueChain(started, []);
    const aPr = await waitForPr(started, a.taskKey);
    const bPr = await waitForPr(started, b.taskKey);
    expect((await cliQueue(worker)).items.find((i) => i.taskKey === b.taskKey)).toBeUndefined();
    expect(bPr.base, detail()).toBe(`feature/${a.taskKey}`);

    // A moves while open: B is rebased onto A's new head.
    const bBefore = fixture(started).remoteSha(`feature/${b.taskKey}`);
    const aHead = pushCommit(started, `feature/${a.taskKey}`, "fix");
    const bMoved = await fixture(started).waitForBranchHead(`feature/${b.taskKey}`, bBefore);
    expect(bMoved).not.toBe(bBefore);
    expect(
      ownCommits(started, `feature/${b.taskKey}`, `feature/${a.taskKey}`).length,
      detail(),
    ).toBe(1);
    const aTip = Bun.spawnSync([
      "git",
      `--git-dir=${worker.remote}`,
      "merge-base",
      "--is-ancestor",
      aHead,
      `refs/heads/feature/${b.taskKey}`,
    ]);
    expect(aTip.exitCode, detail()).toBe(0);

    // A merges (squash) into the default branch: B is retargeted and rebased.
    const bAfterMove = fixture(started).remoteSha(`feature/${b.taskKey}`);
    github.mergePr(aPr.number);
    await pollCli(
      worker,
      "B's PR to be retargeted",
      async () => (bPr.base === worker.baseBranch ? true : undefined),
      60_000,
    );
    const patches = github.writes("PATCH", `/pulls/${bPr.number}`);
    expect(patches.at(-1)?.body, detail()).toMatchObject({ base: worker.baseBranch });
    const rebased = await fixture(started).waitForBranchHead(`feature/${b.taskKey}`, bAfterMove);
    expect(rebased).not.toBe(bAfterMove);
    // Only B's own commit remains on top of the default branch (with A's squash commit).
    const remaining = ownCommits(started, `feature/${b.taskKey}`, worker.baseBranch);
    expect(remaining, detail()).toHaveLength(1);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  300_000,
);

cliTest(
  "A's PR closed without merging: B is not retargeted and is reported blocked",
  async () => {
    const started = await startWorker();
    const { worker, github, detail } = started;
    const { a, b } = await queueChain(started, []);
    const aPr = await waitForPr(started, a.taskKey);
    const bPr = await waitForPr(started, b.taskKey);

    github.closePr(aPr.number);
    const notice = await worker.waitFor(
      "the blocked notice on B's PR",
      () => bPr.comments.find((comment) => comment.body.includes("devintern:stack-blocked")),
      60_000,
    );
    expect(notice.body).toContain("closed without merging");
    // A dependent that waits for B's merge cannot start: its dependency is blocked.
    const c = await add(started, "CHARLIE", ["--after", b.taskKey, "--wait-merge"]);
    const blocked = await pollCli(worker, `${c.taskKey} blocked`, async () => {
      const item = await queued(worker, c.taskKey);
      return item?.dependencyState === "blocked" ? item : undefined;
    });
    expect(blocked.dependencyReason, detail()).toContain(
      `${a.taskKey} PR #${aPr.number} closed without merging`,
    );
    expect(bPr.base).toBe(`feature/${a.taskKey}`);
    expect(github.writes("PATCH", `/pulls/${bPr.number}`), detail()).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  300_000,
);

cliTest(
  "--wait-merge: the dependent waits while A's PR is open and starts from the default branch after the merge",
  async () => {
    const started = await startWorker();
    const { worker, github, detail } = started;
    const { a, b } = await queueChain(started, ["--wait-merge"]);
    const aPr = await waitForPr(started, a.taskKey);

    const waiting = await pollCli(worker, `${b.taskKey} waiting for the merge`, async () => {
      const item = await queued(worker, b.taskKey);
      return item?.dependencyState === "waiting" && item.dependencyReason?.includes("not merged")
        ? item
        : undefined;
    });
    expect(waiting.dependencyMode).toBe("merged");
    expect(waiting.dependencyReason, detail()).toContain(
      `${a.taskKey} PR #${aPr.number} not merged`,
    );
    await Bun.sleep(4_000);
    expect(await cliRuns(worker, b.taskKey)).toHaveLength(0);
    expect(github.prForHead(`feature/${b.taskKey}`)).toBeUndefined();

    github.mergePr(aPr.number);
    const bPr = await waitForPr(started, b.taskKey);
    expect(bPr.base, detail()).toBe(worker.baseBranch);
    expect(bPr.body).not.toContain("Stacked on");
    // Branched from the default branch, which now carries A's squash commit.
    expect(ownCommits(started, `feature/${b.taskKey}`, worker.baseBranch), detail()).toHaveLength(
      1,
    );
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  300_000,
);

function fixture(started: Started): GitHubOfflineWorker {
  return started.fixture;
}
