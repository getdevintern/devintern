/**
 * WIP commits saved by a stopped run get the implementation commit message
 * when a later run delivers them.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { commitUnfinished } from "../src/lib/task/preserve-work";
import { Utils } from "../src/lib/utils";

const KEY = "PROJ-7";
const SUMMARY = "Add the export button";
const NORMAL = `feat: implement ${KEY} - ${SUMMARY}`;

let root: string;
let repo: string;

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

const messages = () => git("log", "--format=%B%x00", "main..HEAD").split(/\0\n?/).filter(Boolean);
/** Everything about the branch's commits except their messages and ids. */
const identities = () => git("log", "--format=%T %an %ae %ad %cn %ce %cd", "--date=raw", "main..");

async function saveWip(file: string, taskKey = KEY, runId = 2496): Promise<void> {
  writeFileSync(join(repo, file), `${file}\n`);
  const result = await commitUnfinished(
    (args, env) => Utils.executeGitCommand(args, { cwd: repo, env }),
    repo,
    { taskKey, runId },
  );
  expect(result).toMatchObject({ committedPaths: [file] });
}

function commit(file: string, message: string): void {
  writeFileSync(join(repo, file), `${file}\n`);
  git("add", file);
  git("commit", "-qm", message);
}

/**
 * Run the pipeline's commit step in the repository. It works in the process
 * cwd, which tests may not change, so it runs in a child started there.
 *
 * @returns The pre-run `HEAD` baseline as the step left it, and its output
 */
function deliver(labels: string[] = []): { headBeforeRun: string; output: string } {
  const src = join(import.meta.dir, "../src/lib");
  const context = {
    enableGit: true,
    taskKey: KEY,
    taskSummary: SUMMARY,
    task: { key: KEY, summary: SUMMARY, labels },
    prTargetBranch: "main",
    hookRetries: 0,
    resumeBranch: "feature/proj-7",
    headBeforeRun: git("rev-parse", "HEAD"),
  };
  const script = `
    const { commitImplementation } = await import(${JSON.stringify(join(src, "agent/run-harness-finalize.ts"))});
    const { runContext } = await import(${JSON.stringify(join(src, "cli/context.ts"))});
    runContext.options = { verbose: false };
    const state = { context: ${JSON.stringify(context)}, output: "" };
    const ok = await commitImplementation(state);
    console.log("\\nheadBeforeRun=" + state.context.headBeforeRun);
    process.exit(ok && state.committed ? 0 : 1);
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: repo,
    env: process.env,
    stderr: "pipe",
  });
  const output = result.stdout.toString() + result.stderr.toString();
  if (result.exitCode !== 0) throw new Error(output);
  return { headBeforeRun: /headBeforeRun=(\w+)/.exec(output)?.[1] ?? "", output };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "wip-reword-"));
  repo = root;
  git("init", "-q", "--bare", "-b", "main", "origin.git");
  git("clone", "-q", "origin.git", "work");
  repo = join(root, "work");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  commit("README.md", "seed");
  git("push", "-q", "origin", "HEAD:main");
  git("checkout", "-q", "-B", "main");
  git("checkout", "-q", "-b", "feature/proj-7");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("delivering saved WIP commits", () => {
  test("a retry with no new changes delivers the WIP commit under the normal message", async () => {
    await saveWip("feature.txt");
    const before = identities();

    const { headBeforeRun } = deliver();

    expect(messages()).toEqual([`${NORMAL}\n`]);
    expect(identities()).toBe(before);
    expect(git("status", "--porcelain")).toBe("");
    // Rewording is not the agent committing: the baseline follows HEAD.
    expect(headBeforeRun).toBe(git("rev-parse", "HEAD"));
  });

  test("with a new implementation commit, only the WIP message is replaced", async () => {
    await saveWip("feature.txt");
    commit("button.txt", "fix: wire the button");
    const before = identities();

    deliver();

    expect(messages()).toEqual(["fix: wire the button\n", `${NORMAL}\n`]);
    expect(identities()).toBe(before);
  });

  test("changes left for the pipeline to commit are delivered on top", async () => {
    await saveWip("feature.txt");
    const tree = git("rev-parse", "HEAD^{tree}");
    writeFileSync(join(repo, "rest.txt"), "rest\n");

    deliver();

    expect(messages()).toEqual([`${NORMAL}\n`, `${NORMAL}\n`]);
    expect(git("rev-parse", "HEAD~1^{tree}")).toBe(tree);
  });

  test("a WIP commit already on origin is untouched", async () => {
    await saveWip("feature.txt");
    git("push", "-q", "origin", "HEAD");
    const head = git("rev-parse", "HEAD");

    deliver();

    expect(git("rev-parse", "HEAD")).toBe(head);
  });

  test("another task's WIP commit and agent-written commits are untouched", async () => {
    await saveWip("base.txt", "PROJ-70");
    commit("agent.txt", `wip(${KEY}): preserve unfinished work from run #3`);
    commit("other.txt", "feat: something else");
    const head = git("rev-parse", "HEAD");

    deliver();

    expect(git("rev-parse", "HEAD")).toBe(head);
  });

  test("a confidential task gets the neutral message only", async () => {
    await saveWip("feature.txt");
    const before = identities();

    deliver(["confidential"]);

    expect(messages()).toEqual([`feat: implement ${KEY}\n`]);
    expect(identities()).toBe(before);
  });

  test("a failure while rewording still delivers", async () => {
    await saveWip("feature.txt");
    const head = git("rev-parse", "HEAD");
    git("config", "commit.gpgsign", "true");
    git("config", "gpg.program", "false");

    const { output } = deliver();

    expect(output).toContain("Could not reword the saved WIP commit message(s)");
    expect(git("rev-parse", "HEAD")).toBe(head);
  });
});
