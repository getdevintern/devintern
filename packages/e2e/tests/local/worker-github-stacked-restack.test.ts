/**
 * Stacked-PR restack conflicts, fully offline (`docs/code/delegation-dependencies.md`).
 *
 * Same fixture as `worker-github-stacked-dependencies.test.ts` (task B stacked
 * on task A's open PR, `providers/fake-github-stacked-pulls.ts` answering
 * `https://api.github.com`), with `deriveMergeability` on so a PR whose head
 * cannot merge into its base reports `dirty`. Content conflicts are shaped by
 * pushing commits straight to the local bare remote, the way a reviewer or an
 * earlier conflict-resolution run would; branch heads are read from the bare
 * remote.
 *
 * - merge fallback: B carries a merge commit that resolved an earlier conflict
 *   with A, so rebasing B conflicts again; the maintainer merges A's new head
 *   into B instead.
 * - real conflict: the merge conflicts too; nothing is pushed and the review
 *   poller's base sync starts a conflict-resolution run for B.
 * - rewritten base: A was force-pushed so it drops a commit B was built on;
 *   a merge would bring it back, so nothing is pushed and the log asks for a
 *   hand rebase.
 */

import { expect, test } from "bun:test";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubOfflineWorker } from "../../helpers/github-offline-worker";
import { cliPath } from "../../helpers/fixture-workspace";
import { singleJson, waitForSettledRun } from "../../helpers/worker-cli-state";
import { FakeGitHubStackedPulls } from "../../providers/fake-github-stacked-pulls";

const cliTest = test.skipIf(!existsSync(cliPath));

const cleanups: Array<{ label: string; run: () => Promise<void> | void }> = [];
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

/** A worker with A's PR and B's PR (stacked on A) open, and handles on both branches. */
async function openStack(deriveMergeability = true) {
  const fixture = new GitHubOfflineWorker({
    createFake: (bare, base) => new FakeGitHubStackedPulls(bare, base),
    deriveMergeability,
    workspaceToml: ["ci_failure_fix = false", 'conflict_resolution = "auto"'],
    env: { WORKER_STACKED_PRS_INTERVAL_SECONDS: "5", WORKER_BASE_SYNC_QUIET_SECONDS: "1" },
  });
  cleanups.push({ label: "GitHub offline worker", run: () => fixture.dispose() });
  await fixture.setup();
  const { worker } = fixture;
  const github = fixture.github as FakeGitHubStackedPulls;
  const detail = () => fixture.detail();

  const keys: string[] = [];
  for (const token of ["ALPHA", "BRAVO"]) {
    const result = await worker.runAdd([
      "--title",
      `Stack ${token.toLowerCase()}`,
      "--body",
      `Add a file for ${token.toLowerCase()}. E2ESTACKFILE${token}`,
      ...(keys[0] ? ["--after", keys[0]] : []),
      "--json",
    ]);
    expect(result.exitCode, result.stderr).toBe(0);
    keys.push(singleJson<{ taskKey: string }>(result).taskKey);
  }
  worker.start();
  await worker.waitForReady();
  const prs = [];
  for (const key of keys) {
    const [run] = await waitForSettledRun(worker, key, 1, 120_000);
    expect(run!.status, detail()).toBe("succeeded");
    prs.push(
      await worker.waitFor(`PR for ${key}`, () => github.prForHead(`feature/${key}`), 30_000),
    );
  }
  const [aPr, bPr] = prs as [(typeof prs)[number], (typeof prs)[number]];
  expect(bPr.base, detail()).toBe(aPr.head);
  return { fixture, worker, github, detail, aPr, bPr, a: aPr.head, b: bPr.head };
}

type Stack = Awaited<ReturnType<typeof openStack>>;

/** A scratch clone of the bare remote for building commits the way a person would. */
function scratchClone(stack: Stack) {
  const dir = mkdtempSync(join(tmpdir(), "devintern-e2e-restack-"));
  cleanups.push({
    label: `clone ${dir}`,
    run: () => rmSync(dir, { recursive: true, force: true }),
  });
  const env = { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=E2E Person", "-c", "user.email=person@example.com", ...args],
      { cwd: dir, env },
    );
    return { ok: result.exitCode === 0, out: result.stdout.toString().trim(), err: result.stderr };
  };
  const must = (...args: string[]) => {
    const result = git(...args);
    if (!result.ok) throw new Error(`git ${args.join(" ")}: ${result.err}`);
    return result.out;
  };
  must("clone", "--quiet", stack.worker.remote, ".");
  /** Check out `ref` on a new branch `name`, write `file`, commit. */
  const commit = (name: string, ref: string, file: string, text: string) => {
    must("checkout", "--quiet", "-B", name, ref);
    writeFileSync(join(dir, file), text);
    must("add", file);
    must("commit", "--quiet", "-m", `edit ${file}`);
    return must("rev-parse", "HEAD");
  };
  return { must, git, commit };
}

/** Run `git` against the bare remote. */
function bare(stack: Stack, ...args: string[]): string {
  const result = Bun.spawnSync(["git", `--git-dir=${stack.worker.remote}`, ...args]);
  return result.stdout.toString().trim();
}

const isAncestor = (stack: Stack, ancestor: string, of: string) =>
  Bun.spawnSync([
    "git",
    `--git-dir=${stack.worker.remote}`,
    "merge-base",
    "--is-ancestor",
    ancestor,
    of,
  ]).exitCode === 0;

const conflictRuns = (stack: Stack) =>
  stack.worker.runRecords().filter((r) => r.origin === "conflict_resolution");

cliTest(
  "restack: a rebase that conflicts only because of an earlier resolution merge falls back to merging the base",
  async () => {
    const stack = await openStack();
    const { github, worker, fixture, detail, a, b, bPr } = stack;
    const clone = scratchClone(stack);
    // A conflict between A (shared.txt = A1) and B (shared.txt = B1) was already
    // resolved on B's branch with a merge commit that took A1 in.
    const a1 = clone.commit("a1", `origin/${a}`, "shared.txt", "A1\n");
    clone.commit("b1", `origin/${b}`, "shared.txt", "B1\n");
    expect(clone.git("merge", "--no-ff", "-m", "Resolve conflict with A", a1).ok).toBe(false);
    clone.must("checkout", "--quiet", "--theirs", "shared.txt");
    clone.must("add", "shared.txt");
    clone.must("commit", "--quiet", "--no-edit");
    const bOld = clone.must("rev-parse", "HEAD");
    clone.must("push", "--quiet", "origin", `HEAD:refs/heads/${b}`);
    // Then A moves on (without touching shared.txt), so rebasing B replays B1
    // onto an A that has shared.txt too and conflicts, while a merge is clean.
    const a2 = clone.commit("a2", a1, "a2.txt", "A2\n");
    clone.must("push", "--quiet", "origin", `HEAD:refs/heads/${a}`);

    const bNew = await fixture.waitForBranchHead(b, bOld, 90_000);
    expect(bare(stack, "rev-list", "--parents", "-n1", bNew).split(" "), detail()).toHaveLength(3);
    expect(bare(stack, "log", "-1", "--format=%s", bNew)).toBe(`Merge branch '${a}' into ${b}`);
    // Pushed with the lease: B's old head and A's new head are both in the new one.
    expect(isAncestor(stack, bOld, bNew), detail()).toBe(true);
    expect(isAncestor(stack, a2, bNew), detail()).toBe(true);
    expect(bPr.state).toBe("open");
    expect(bPr.base).toBe(a);
    expect(conflictRuns(stack), detail()).toEqual([]);
    expect(
      worker.agentInvocations().filter((i) => i.mode === "conflict"),
      detail(),
    ).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  300_000,
);

cliTest(
  "restack: a merge that conflicts too pushes nothing and leaves the PR to conflict resolution",
  async () => {
    // Mergeability is derived only once the maintainer has reported the
    // conflict, so base sync cannot race it and push a resolution first.
    const stack = await openStack(false);
    const { github, worker, fixture, detail, a, b } = stack;
    const clone = scratchClone(stack);
    // B edits shared.txt first; then A edits the same file differently.
    const bOld = clone.commit("b1", `origin/${b}`, "shared.txt", "B1\n");
    clone.must("push", "--quiet", "origin", `HEAD:refs/heads/${b}`);
    clone.commit("a1", `origin/${a}`, "shared.txt", "A1\n");
    clone.must("push", "--quiet", "origin", `HEAD:refs/heads/${a}`);

    await worker.waitFor(
      "the restack conflict in the worker log",
      () =>
        worker.logs.includes(`${b}`) && worker.logs.includes("leaving it to base sync")
          ? true
          : undefined,
      90_000,
    );
    expect(fixture.remoteSha(b), detail()).toBe(bOld);
    expect(worker.logs).toContain("conflicts with");
    expect(conflictRuns(stack), detail()).toEqual([]);
    // Now the fake reports B's PR dirty (the real host does), and base sync
    // starts a conflict-resolution run for it.
    github.deriveMergeability = true;
    const run = await worker.waitFor(
      "a conflict-resolution run for B",
      () => conflictRuns(stack).find((r) => r.branch === b),
      120_000,
    );
    expect(run.origin, detail()).toBe("conflict_resolution");
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  300_000,
);

cliTest(
  "restack: a base rewritten by force-push is not merged back in",
  async () => {
    const stack = await openStack();
    const { github, worker, fixture, detail, a, b } = stack;
    const clone = scratchClone(stack);
    const aOld = fixture.remoteSha(a)!;
    clone.must("fetch", "--quiet", "origin");
    // A gains a commit on greeting.ts and the maintainer restacks B onto it.
    const bBefore = fixture.remoteSha(b)!;
    clone.commit("a1", `origin/${a}`, "src/greeting.ts", 'export const greeting = "A1";\n');
    clone.must("push", "--quiet", "origin", `HEAD:refs/heads/${a}`);
    const bOnA1 = await fixture.waitForBranchHead(b, bBefore, 90_000);
    clone.must("fetch", "--quiet", "origin");
    // B builds on A1, then A is force-pushed to drop A1 and add an unrelated commit.
    clone.commit("b1", bOnA1, "src/greeting.ts", 'export const greeting = "B1";\n');
    clone.must("push", "--quiet", "origin", `HEAD:refs/heads/${b}`);
    const bOld = clone.must("rev-parse", "HEAD");
    clone.commit("a2", aOld, "a2.txt", "A2\n");
    clone.must("push", "--quiet", "--force", "origin", `HEAD:refs/heads/${a}`);

    await worker.waitFor(
      "the hand-rebase request in the worker log",
      () => (worker.logs.includes(`Rebase ${b} by hand`) ? true : undefined),
      90_000,
    );
    expect(worker.logs).toContain("no conflict resolution will run");
    expect(fixture.remoteSha(b), detail()).toBe(bOld);
    expect(conflictRuns(stack), detail()).toEqual([]);
    expect(github.unexpectedRequests, detail()).toEqual([]);
  },
  300_000,
);
