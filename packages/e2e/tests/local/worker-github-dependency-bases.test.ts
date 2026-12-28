/**
 * Which base a delegated dependent starts from on a GitHub repo, fully offline
 * (`docs/code/delegation-dependencies.md`, `docs/code/usage.md`). Same fixture
 * as `worker-github-stacked-dependencies.test.ts` (`helpers/stacked-worker.ts`):
 *
 * - merging the PR of a run its agent reported as `blocked` releases its
 *   dependent, while closing such a PR does not;
 * - a stacked dependent branches from what `origin` has for its base, not from
 *   the worker's diverged local copy;
 * - a `Target branch:` line overrides the stacked base.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliPath } from "../../helpers/fixture-workspace";
import {
  addStackTask,
  cloneRemote,
  ownCommits,
  queuedItem,
  remoteContains,
  startStackedWorker,
  registerCleanups,
  waitForPr,
} from "../../helpers/stacked-worker";
import type { Started } from "../../helpers/stacked-worker";
import { cliRuns, pollCli, waitForSettledRun } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));
const cleanups = registerCleanups();

/** The fake token must not reach CLI output, plain or URL-encoded. */
function expectNoToken({ github, worker }: Started, ...outputs: string[]): void {
  const text = [...outputs, worker.tail()].join("\n");
  for (const secret of [github.token, encodeURIComponent(github.token)]) {
    expect(text.includes(secret), "the GitHub token appears in CLI output").toBe(false);
  }
}

/** Why the worker's PR registry says a task's PR closed, once it has noticed. */
function prCloseReason({ worker }: Started, key: string): string | undefined {
  const db = new Database(worker.dbPath, { readonly: true });
  try {
    const row = db.query("SELECT close_reason FROM agent_prs WHERE task_key = ?").get(key) as {
      close_reason: string | null;
    } | null;
    return row?.close_reason ?? undefined;
  } finally {
    db.close();
  }
}

async function waitForBlocked(started: Started, key: string) {
  return await pollCli(started.worker, `${key} blocked`, async () => {
    const item = await queuedItem(started.worker, key);
    return item?.dependencyState === "blocked" ? item : undefined;
  });
}

cliTest(
  "merging the PR of a run its agent reported as blocked releases the dependent; closing one does not",
  async () => {
    const started = await startStackedWorker(cleanups);
    const { worker, github, detail } = started;
    const blockedBody = 'Change the greeting to "Hello, world!". E2EOUTCOMEBLOCKED';
    const a = await addStackTask(started, "ALPHA", [], blockedBody);
    const b = await addStackTask(started, "BRAVO", ["--after", a.taskKey]);
    // The control: the same blocked upstream, whose PR is closed instead.
    const x = await addStackTask(started, "XRAY", [], blockedBody);
    const y = await addStackTask(started, "YANKEE", ["--after", x.taskKey]);
    worker.start();
    await worker.waitForReady();

    const upstreamPr = async (key: string) => {
      const [run] = await waitForSettledRun(worker, key, 1, 120_000);
      expect(run!.status, detail()).toBe("escalated");
      const pr = await worker.waitFor(`PR for ${key}`, () => github.prForHead(`feature/${key}`));
      return { run: run!, pr };
    };
    const aRun = await upstreamPr(a.taskKey);
    const xRun = await upstreamPr(x.taskKey);
    for (const [dependent, upstream] of [
      [b, a],
      [y, x],
    ] as const) {
      const item = await waitForBlocked(started, dependent.taskKey);
      expect(item.dependencyReason, detail()).toContain(`${upstream.taskKey} escalated`);
      expect(await cliRuns(worker, dependent.taskKey)).toHaveLength(0);
    }

    github.closePr(xRun.pr.number);
    await worker.waitFor(
      "the worker to record the closed PR",
      () => (prCloseReason(started, x.taskKey) === "closed" ? true : undefined),
      60_000,
    );
    const merged = github.mergePr(aRun.pr.number);
    const bPr = await waitForPr(started, b.taskKey);

    // B started from a base that carries A's work.
    expect(bPr.base, detail()).toBe(worker.baseBranch);
    expect(remoteContains(started, `feature/${b.taskKey}`, merged), detail()).toBe(true);
    // Merging does not rewrite what A's run reported.
    const [after] = await cliRuns(worker, a.taskKey);
    expect(after!.status).toBe("escalated");
    expect(after!.outcomeReason).toBe("blocked: E2E fixture gate failed");
    expect(after!.outcomeReason).toBe(aRun.run.outcomeReason);
    // B ran after the closure, so Y had every chance to start and did not.
    const still = await waitForBlocked(started, y.taskKey);
    expect(still.dependencyReason, detail()).toContain(`${x.taskKey} escalated`);
    expect(await cliRuns(worker, y.taskKey)).toHaveLength(0);
    expect(github.prForHead(`feature/${y.taskKey}`)).toBeUndefined();
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expectNoToken(started, a.json, b.json, JSON.stringify(still));
  },
  360_000,
);

cliTest(
  "--stack: the dependent branches from origin's rewritten base, not the worker's diverged copy",
  async () => {
    const started = await startStackedWorker(cleanups);
    const { worker, github, detail } = started;
    const a = await addStackTask(started, "ALPHA");
    worker.start();
    await worker.waitForReady();
    await waitForPr(started, a.taskKey);
    const branch = `feature/${a.taskKey}`;

    // A reviewer amends A's commit and force-pushes.
    const { dir, git } = cloneRemote(started, branch);
    const oldHead = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "src/reviewed.ts"), "export const reviewed = true;\n");
    git("add", "src/reviewed.ts");
    git("commit", "--quiet", "--amend", "-m", "rewritten by a reviewer");
    git("push", "--quiet", "--force", "origin", branch);
    const newHead = git("rev-parse", "HEAD");

    // The precondition: the worker's own copy of the branch still has the old commit.
    const repoDir = join(worker.workspaceDir, "repos", `${worker.repoName}.git`);
    const local = Bun.spawnSync([
      "git",
      `--git-dir=${repoDir}`,
      "rev-parse",
      `refs/heads/${branch}`,
    ]);
    expect(local.stdout.toString().trim(), local.stderr.toString()).toBe(oldHead);

    const b = await addStackTask(started, "BRAVO", ["--stack", "--after", a.taskKey]);
    const bPr = await waitForPr(started, b.taskKey);

    expect(bPr.base, detail()).toBe(branch);
    expect(remoteContains(started, `feature/${b.taskKey}`, newHead), detail()).toBe(true);
    expect(remoteContains(started, `feature/${b.taskKey}`, oldHead), detail()).toBe(false);
    expect(ownCommits(started, `feature/${b.taskKey}`, branch), detail()).toHaveLength(1);
    const unfinished = readdirSync(repoDir, { recursive: true, encoding: "utf8" }).filter((path) =>
      /(^|\/)(MERGE_HEAD|rebase-merge|rebase-apply)$/.test(path),
    );
    expect(unfinished).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expectNoToken(started, a.json, b.json);
  },
  300_000,
);

cliTest(
  "Target branch: overrides the stacked base, and a missing branch falls back to the default",
  async () => {
    const started = await startStackedWorker(cleanups);
    const { worker, github, detail } = started;
    const release = cloneRemote(started, worker.baseBranch);
    release.git("checkout", "--quiet", "-b", "release");
    release.git("commit", "--quiet", "--allow-empty", "-m", "release only");
    release.git("push", "--quiet", "origin", "release");
    const releaseHead = release.git("rev-parse", "HEAD");

    const a = await addStackTask(started, "ALPHA");
    const target = (token: string, branch: string) =>
      addStackTask(
        started,
        token,
        ["--after", a.taskKey],
        `Add a file. E2ESTACKFILE${token}\n\nTarget branch: ${branch}`,
      );
    const b = await target("BRAVO", "release");
    const c = await target("CHARLIE", "no-such-branch");
    expect(b.dependencyMode, b.json).toBe("stacked");
    worker.start();
    await worker.waitForReady();

    const aPr = await waitForPr(started, a.taskKey);
    const aHead = started.fixture.remoteSha(aPr.head)!;
    const bPr = await waitForPr(started, b.taskKey);
    const cPr = await waitForPr(started, c.taskKey);
    // A stayed open, so both dependents would otherwise have stacked on it.
    expect(aPr.state).toBe("open");

    expect(bPr.base, detail()).toBe("release");
    expect(remoteContains(started, bPr.head, releaseHead), detail()).toBe(true);
    expect(remoteContains(started, bPr.head, aHead), detail()).toBe(false);
    expect(bPr.body).not.toContain("Stacked on");
    await worker.waitForOutput(/explicit "Target branch: release" .* wins over the stacked base/);

    expect(cPr.base, detail()).toBe(worker.baseBranch);
    expect(remoteContains(started, cPr.head, aHead), detail()).toBe(false);
    expect(cPr.body).not.toContain("Stacked on");
    await worker.waitForOutput(/Target branch 'no-such-branch' not found on remote, falling back/);
    expect(github.unexpectedRequests, detail()).toEqual([]);
    expectNoToken(started, a.json, b.json, c.json);
  },
  300_000,
);
