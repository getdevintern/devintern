/**
 * Worker handling of a mid-run usage limit whose WIP commit a Git hook rejects.
 *
 * Drives the real built `devintern worker` daemon with a `claude-code,codex`
 * chain of local stubs (`helpers/harness-stubs.ts`), `usage_limit_resume =
 * "wait"`, and a real `pre-commit` hook (`helpers/git-hooks.ts`) that rejects
 * every commit while a sentinel file exists. The successful delegate is the
 * deterministic fixture agent. No real agent CLI, account, model call, or
 * network access is involved.
 *
 * - The rejected WIP commit publishes nothing, the uncommitted edit stays in
 *   its kept worktree, and the retry on the same harness runs in that same
 *   worktree with `--resume <session>`; the delivery commit then passes the
 *   hook and the branch holds both edits.
 * - Editing the task's brief while it waits still reuses the worktree, but the
 *   retry starts a new session (no `--resume`).
 */

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOOK_REJECTION, installSentinelHook } from "../../helpers/git-hooks";
import {
  configureFailover,
  createPartialEditArgvLimitOnceStub,
  invocationCount,
  recordedSpawnArgv,
  settleInjectedTask,
  stubDiagnostics,
} from "../../helpers/harness-stubs";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const TASK_BODY = "Change the greeting to Hello, world! and run bun test.";

function flagValue(argv: string[] | undefined, flag: string): string | undefined {
  const index = argv?.indexOf(flag) ?? -1;
  return index < 0 ? undefined : argv?.[index + 1];
}

/**
 * Start a worker whose first `claude-code` spawn leaves an edit, hits the
 * limit, and has its WIP commit rejected; wait until the run is deferred.
 */
async function deferWithRejectedWip(worker: WorkerFixture) {
  await worker.prepare();
  const hook = installSentinelHook(worker);
  let argvLog = "";
  let cwdLog = "";
  const stubs = configureFailover(worker, {
    primaryStub: ({ dir, invocations, agentPath }) => {
      argvLog = join(dir, "claude-code-argv.txt");
      cwdLog = join(dir, "claude-code-cwd.txt");
      return createPartialEditArgvLimitOnceStub(
        dir,
        "claude-code-hook-limit.sh",
        invocations,
        argvLog,
        cwdLog,
        agentPath,
      );
    },
  });
  const task = await worker.addTask({ title: "Hook rejects the WIP", body: TASK_BODY });
  worker.start();
  await worker.waitForReady();
  await worker.waitForOutput(/waits for claude-code's usage limit to reset/, 60_000);
  const diagnostics = stubDiagnostics(worker, stubs, () => [
    `argv: ${JSON.stringify(recordedSpawnArgv(argvLog))}`,
    `worktrees: ${JSON.stringify(worker.allTaskWorktrees())}`,
  ]);
  const cwds = () =>
    existsSync(cwdLog) ? readFileSync(cwdLog, "utf8").split("\n").filter(Boolean) : [];
  return { hook, task, stubs, diagnostics, argv: () => recordedSpawnArgv(argvLog), cwds };
}

cliTest(
  "a hook-rejected WIP commit keeps the worktree and the usage_limit_resume wait retry resumes the session there",
  async () => {
    const worker = new WorkerFixture({ workspaceTomlExtra: 'usage_limit_resume = "wait"' });
    try {
      const run = await deferWithRejectedWip(worker);
      const { diagnostics, task } = run;

      // The hook rejected the WIP commit: nothing was pushed for the task, and
      // the uncommitted edit is still in exactly one kept worktree.
      expect(worker.logs, diagnostics()).toContain(HOOK_REJECTION);
      expect(await worker.remoteBranches(), diagnostics()).toEqual([worker.baseBranch]);
      const kept = worker.taskWorktrees();
      expect(kept, diagnostics()).toHaveLength(1);
      const worktreePath = join(worker.workspaceDir, "worktrees", worker.repoName, kept[0]!);
      expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toContain(
        "Partial edit by the interrupted agent.",
      );
      expect(existsSync(join(worktreePath, ".git")), diagnostics()).toBe(true);
      expect(worker.logs).toMatch(/keeping|kept|unsaved work|not pushed/i);

      // The kept worktree survives while the task waits (stale sweeps included).
      await Bun.sleep(3_000);
      expect(worker.taskWorktrees(), diagnostics()).toEqual(kept);

      run.hook.release();
      const cleared = await worker.runCli(["worker", "harness", "clear-limit", "claude-code"]);
      expect(cleared.exitCode).toBe(0);
      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["deferred", "succeeded"]);
      expect(invocationCount(run.stubs.primaryInvocations), diagnostics()).toBe(2);
      expect(invocationCount(run.stubs.fallbackInvocations), diagnostics()).toBe(0);

      // Same harness, same worktree, same session.
      const [first, second] = run.argv();
      const sessionId = flagValue(first, "--session-id");
      expect(sessionId, diagnostics()).toMatch(/^[0-9a-f-]{36}$/);
      expect(flagValue(second, "--resume"), diagnostics()).toBe(sessionId);
      const [firstCwd, secondCwd] = run.cwds();
      expect(secondCwd, diagnostics()).toBe(firstCwd);
      expect(firstCwd, diagnostics()).toContain(kept[0]!);
      expect(worker.logs).toContain(`Resuming Claude Code session ${sessionId}`);

      // Delivery passed the hook; the branch holds both edits, one worktree was used.
      const branch = `feature/${task.task_key}`;
      expect(await worker.remoteBranches(), diagnostics()).toEqual(
        [worker.baseBranch, branch].sort(),
      );
      expect(await worker.branchFile(branch, "README.md")).toContain(
        "Partial edit by the interrupted agent.",
      );
      expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";',
      );
      await worker.waitFor("the kept worktree to be cleaned up", () =>
        worker.taskWorktrees().length === 0 ? true : undefined,
      );
    } finally {
      await worker.dispose();
    }
  },
  240_000,
);

cliTest(
  "editing a deferred task's brief keeps the hook-rejected worktree but the retry starts a new session",
  async () => {
    const worker = new WorkerFixture({ workspaceTomlExtra: 'usage_limit_resume = "wait"' });
    try {
      const run = await deferWithRejectedWip(worker);
      const { diagnostics, task } = run;
      const kept = worker.taskWorktrees();
      expect(kept, diagnostics()).toHaveLength(1);

      const updated = await worker.runCli(
        ["worker", "task", "update", task.task_key, "--body-file", "-", "--json"],
        { stdin: `${TASK_BODY} Keep the exclamation mark.\n` },
      );
      expect(updated.exitCode, `${updated.stdout}\n${updated.stderr}\n${diagnostics()}`).toBe(0);

      run.hook.release();
      const cleared = await worker.runCli(["worker", "harness", "clear-limit", "claude-code"]);
      expect(cleared.exitCode).toBe(0);
      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["deferred", "succeeded"]);
      expect(invocationCount(run.stubs.fallbackInvocations), diagnostics()).toBe(0);

      // A new session: no `--resume`, a fresh `--session-id`.
      const [first, second] = run.argv();
      expect(second, diagnostics()).not.toContain("--resume");
      expect(flagValue(second, "--session-id"), diagnostics()).toMatch(/^[0-9a-f-]{36}$/);
      expect(flagValue(second, "--session-id")).not.toBe(flagValue(first, "--session-id"));
      expect(worker.logs).not.toContain("Resuming Claude Code session");

      // The worktree (and the uncommitted edit in it) is still taken over: only
      // the session is dropped, so the agent starts over from the full brief.
      const [firstCwd, secondCwd] = run.cwds();
      expect(secondCwd, diagnostics()).toBe(firstCwd);
      expect(firstCwd, diagnostics()).toContain(kept[0]!);
      const branch = `feature/${task.task_key}`;
      expect(await worker.remoteBranches(), diagnostics()).toContain(branch);
      expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";',
      );
    } finally {
      await worker.dispose();
    }
  },
  240_000,
);
