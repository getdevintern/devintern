/**
 * One-shot `devintern <task> --create-pr` from a person's own checkout whose
 * local base branch and the remote each have a commit the other lacks, offline.
 *
 * Documented result (`docs/code/usage.md`, "Target branch from the task"): the
 * task starts from the local base with the remote changes merged in, or from
 * the local base as it is when the two conflict. The checkout must stay free of
 * a half-finished merge and keep the unpushed commit either way.
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEachCleanup } from "../../helpers/cleanup-hooks";
import { cliPath } from "../../helpers/fixture-workspace";
import { GitHubStandaloneScenario } from "../../helpers/github-standalone-scenario";
import {
  BASE_BRANCH,
  commitParents,
  isAncestor,
  revParse,
  showFile,
} from "../../helpers/gitlab-webhook-scenario";
import { AGENT_TEST_TIMEOUT_MS, checkedCommand, command } from "../../helpers/process";
import type { CommandResult } from "../../helpers/process";

const cliTest = test.skipIf(!existsSync(cliPath));

const TASK_KEY = "e2e-diverged-base";
const FEATURE_BRANCH = `feature/${TASK_KEY}`;
const LOCAL_TEXT = "Unpushed local note.\n";
const REMOTE_TEXT = "Remote note.\n";

let scenario: GitHubStandaloneScenario | undefined;

afterEachCleanup(() => {
  scenario?.dispose();
  scenario = undefined;
});

/** Commit one file on the base branch checked out in `cwd`; returns the commit. */
async function commitFile(
  s: GitHubStandaloneScenario,
  cwd: string,
  file: string,
  content: string,
): Promise<string> {
  writeFileSync(join(cwd, file), content);
  await checkedCommand(["git", "add", file], cwd, s.env);
  await checkedCommand(["git", "commit", "-m", `Change ${file}`], cwd, s.env);
  return checkedCommand(["git", "rev-parse", "HEAD"], cwd, s.env);
}

/**
 * Leave one unpushed commit on the checkout's base and push a different one to
 * the remote from a second clone. The checkout has not fetched it.
 */
async function openDiverged(localFile: string, remoteFile: string) {
  const s = (scenario = new GitHubStandaloneScenario());
  await s.open(undefined, { servePull: false });
  const local = await commitFile(s, s.seed, localFile, LOCAL_TEXT);
  const teammate = join(s.root, "teammate");
  await checkedCommand(["git", "clone", s.remote, teammate], s.root, s.env);
  const remote = await commitFile(s, teammate, remoteFile, REMOTE_TEXT);
  await checkedCommand(["git", "push", "origin", BASE_BRANCH], teammate, s.env);
  return { s, local, remote };
}

/** Commit the checkout's own base branch points at. */
function localBase(s: GitHubStandaloneScenario): string {
  return revParse(s.gitBin, join(s.seed, ".git"), BASE_BRANCH);
}

/** Run the greeting task from the checkout. */
function runTask(s: GitHubStandaloneScenario): Promise<CommandResult> {
  const task = join(s.root, `${TASK_KEY}.md`);
  writeFileSync(
    task,
    `---\nkey: ${TASK_KEY}\n---\n# Expand the greeting\n\nChange the greeting to Hello, world!\n`,
  );
  return s.run(
    [
      task,
      "--create-pr",
      "--skip-clarity-check",
      "--skip-comments",
      "--hook-retries",
      "0",
      "--no-update",
    ],
    { E2E_AGENT_MODE: "implement" },
  );
}

/** The task's change was pushed and proposed into the base, which itself was not pushed to. */
function expectDelivered(s: GitHubStandaloneScenario, result: CommandResult, remote: string): void {
  expect(result.exitCode, s.output(result)).toBe(0);
  expect(showFile(s.gitBin, s.remote, FEATURE_BRANCH, "src/greeting.ts")).toBe(
    'export const greeting = "Hello, world!";\n',
  );
  expect(s.github.writes("POST", `/repos/${s.github.slug}/pulls`)).toHaveLength(1);
  expect(s.github.created).toMatchObject({ head: FEATURE_BRANCH, base: BASE_BRANCH });
  expect(revParse(s.gitBin, s.remote, BASE_BRANCH)).toBe(remote);
  expect(s.github.unexpectedRequests).toEqual([]);
  expect(s.leaksToken(result)).toBe(false);
  expect(s.filesContainingToken()).toEqual([]);
}

/** No merge or rebase is in progress, and neither the index nor the tree has leftovers. */
async function expectCleanCheckout(s: GitHubStandaloneScenario): Promise<void> {
  const git = (...args: string[]) => checkedCommand(["git", ...args], s.seed, s.env);
  for (const state of ["MERGE_HEAD", "rebase-merge", "rebase-apply"]) {
    const path = resolve(s.seed, await git("rev-parse", "--git-path", state));
    expect(existsSync(path), state).toBe(false);
  }
  expect(await git("ls-files", "--unmerged")).toBe("");
  expect(await git("status", "--porcelain")).toBe("");
}

for (const hostileConfig of [false, true]) {
  cliTest(
    `a diverged base ${hostileConfig ? "under pull.rebase=true and pull.ff=only " : ""}is merged, and the task branch holds both commits`,
    async () => {
      const { s, local, remote } = await openDiverged("LOCAL_NOTE.md", "REMOTE_NOTE.md");
      if (hostileConfig) {
        const config = join(s.root, "gitconfig");
        writeFileSync(config, "[pull]\n\trebase = true\n\tff = only\n");
        s.env.GIT_CONFIG_GLOBAL = config;
        // Control: with these settings a plain pull refuses the diverged branch.
        const plain = await command(["git", "pull", "origin", BASE_BRANCH], s.seed, s.env);
        expect(plain.exitCode).not.toBe(0);
        expect(plain.stderr).toContain("Not possible to fast-forward");
        expect(localBase(s)).toBe(local);
      }

      const result = await runTask(s);

      expectDelivered(s, result, remote);
      // One task commit on top of the local base, which merged the remote in.
      const base = localBase(s);
      const pushed = revParse(s.gitBin, s.remote, FEATURE_BRANCH);
      expect(commitParents(s.gitBin, s.remote, pushed)).toEqual([base]);
      expect(commitParents(s.gitBin, s.remote, base)).toEqual([local, remote]);
      expect(showFile(s.gitBin, s.remote, FEATURE_BRANCH, "LOCAL_NOTE.md")).toBe(LOCAL_TEXT);
      expect(showFile(s.gitBin, s.remote, FEATURE_BRANCH, "REMOTE_NOTE.md")).toBe(REMOTE_TEXT);
      await expectCleanCheckout(s);
    },
    AGENT_TEST_TIMEOUT_MS,
  );
}

cliTest(
  "a diverged base that conflicts is left as it is, and the task branch starts from it",
  async () => {
    const { s, local, remote } = await openDiverged("README.md", "README.md");

    const result = await runTask(s);

    expectDelivered(s, result, remote);
    // The merge was attempted and did conflict, so the clean state below is an undo.
    expect(result.stdout).toContain("Merge conflict in README.md");
    expect(result.stdout).toContain("Continuing with local version of the branch");
    expect(localBase(s)).toBe(local);
    const pushed = revParse(s.gitBin, s.remote, FEATURE_BRANCH);
    expect(commitParents(s.gitBin, s.remote, pushed)).toEqual([local]);
    expect(isAncestor(s.gitBin, s.remote, remote, pushed)).toBe(false);
    // Exact contents, so conflict markers in the tree or the commit would show.
    expect(readFileSync(join(s.seed, "README.md"), "utf8")).toBe(LOCAL_TEXT);
    expect(showFile(s.gitBin, s.remote, FEATURE_BRANCH, "README.md")).toBe(LOCAL_TEXT);
    await expectCleanCheckout(s);
  },
  AGENT_TEST_TIMEOUT_MS,
);
