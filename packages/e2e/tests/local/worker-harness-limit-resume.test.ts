/**
 * Worker handling of a usage limit that hits in the middle of, or just after,
 * an agent run.
 *
 * Drives the real built `devintern worker` daemon with a `claude-code,codex`
 * chain whose CLIs are local stubs under the fixture root (`helpers/harness-stubs.ts`);
 * the successful delegate is the deterministic fixture agent. No real agent
 * CLI, account, model call, or network access is involved.
 *
 * - Work an agent left uncommitted before the limit is saved on the task branch
 *   and the failover retry continues it (and never saves secret-looking files).
 * - With `usage_limit_resume = "wait"` the retry on the same harness resumes
 *   the interrupted agent session.
 * - A limit printed after the agent finished keeps the finished result.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  FAKE_SECRET_VALUE,
  configureFailover,
  createArgvLimitOnceStub,
  createFinishedThenLimitStub,
  createPartialWorkLimitStub,
  invocationCount,
  recordedSpawnArgv,
  settleInjectedTask,
  stubDiagnostics,
} from "../../helpers/harness-stubs";
import { checkedCommand } from "../../helpers/process";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const TASK_BODY = "Change the greeting to Hello, world! and run bun test.";

/** Every blob path reachable from any ref of the local bare remote. */
async function remoteTreePaths(worker: WorkerFixture): Promise<string[]> {
  const refs = (await worker.remoteBranches()).map((branch) => `refs/heads/${branch}`);
  const paths = new Set<string>();
  for (const ref of refs) {
    const listing = await checkedCommand(
      ["git", "--git-dir", worker.remote, "ls-tree", "-r", "--name-only", ref],
      worker.root,
      worker.env,
    );
    for (const path of listing.split("\n").filter(Boolean)) paths.add(path);
  }
  return [...paths];
}

/** Whether `needle` occurs in any blob reachable from any remote ref. */
async function remoteContainsText(worker: WorkerFixture, needle: string): Promise<boolean> {
  const output = await checkedCommand(
    ["git", "--git-dir", worker.remote, "grep", "-l", "-F", needle, "--all-match"].concat(
      (await worker.remoteBranches()).map((branch) => `refs/heads/${branch}`),
    ),
    worker.root,
    worker.env,
  ).catch(() => "");
  return output.trim() !== "";
}

cliTest(
  "work an agent made before a mid-run usage limit is preserved and the failover retry continues it",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, invocations }) =>
          createPartialWorkLimitStub(dir, "claude-code-partial-limit.sh", invocations),
      });
      const task = await worker.addTask({ title: "Preserve interrupted work", body: TASK_BODY });
      worker.start();
      await worker.waitForReady();
      const diagnostics = stubDiagnostics(worker, stubs);

      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["deferred", "succeeded"]);
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(1);

      const branch = worker
        .runRecords(task.task_key)
        .find((run) => run.status === "succeeded")?.branch;
      expect(branch, diagnostics()).toBe(`feature/${task.task_key}`);
      // The retry continued the same branch instead of cutting `-attempt-2`.
      expect(await worker.remoteBranches()).toEqual(
        [worker.baseBranch, `feature/${task.task_key}`].sort(),
      );

      // Both the interrupted agent's work and the fallback's change are delivered.
      expect(await worker.branchFile(branch ?? "", "README.md")).toContain(
        "Partial edit by the interrupted agent.",
      );
      expect(await worker.branchFile(branch ?? "", "src/partial-work.ts")).toContain("interrupted");
      expect(await worker.branchFile(branch ?? "", "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";',
      );
      expect(worker.logs).toContain("Committed unfinished work");
      expect(worker.logs).toContain("not pushed");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "a deferred run's secret-looking file is never resumed, committed, pushed, or logged",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, invocations }) =>
          createPartialWorkLimitStub(dir, "claude-code-secret-limit.sh", invocations, {
            secret: true,
          }),
      });
      const task = await worker.addTask({ title: "Withhold secrets", body: TASK_BODY });
      worker.start();
      await worker.waitForReady();
      const diagnostics = stubDiagnostics(worker, stubs);

      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["deferred", "succeeded"]);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(1);

      // The interrupted run is not resumed: its branch is never pushed and the
      // retry cuts a fresh `-attempt-2` branch from the base.
      const runs = worker.runRecords(task.task_key);
      expect(runs[0]?.outcome_reason, diagnostics()).toContain(
        "branch is not resumed automatically",
      );
      expect(runs[1]?.branch, diagnostics()).toBe(`feature/${task.task_key}-attempt-2`);
      expect(await worker.remoteBranches(), diagnostics()).toEqual(
        [worker.baseBranch, `feature/${task.task_key}-attempt-2`].sort(),
      );
      const delivered = await remoteTreePaths(worker);
      expect(delivered, diagnostics()).not.toContain("src/partial-work.ts");
      expect(delivered, diagnostics()).not.toContain(".env");
      expect(await remoteContainsText(worker, FAKE_SECRET_VALUE), diagnostics()).toBe(false);
      expect(worker.logs).not.toContain(FAKE_SECRET_VALUE);
      const records = JSON.stringify(worker.runRecords(task.task_key));
      expect(records).not.toContain(FAKE_SECRET_VALUE);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  'with usage_limit_resume = "wait" the retry on the same harness resumes the interrupted agent session',
  async () => {
    const worker = new WorkerFixture({ workspaceTomlExtra: 'usage_limit_resume = "wait"' });
    try {
      await worker.prepare();
      let argvLog = "";
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, invocations, agentPath }) => {
          argvLog = `${dir}/claude-code-argv.txt`;
          return createArgvLimitOnceStub(
            dir,
            "claude-code-session-limit.sh",
            invocations,
            argvLog,
            agentPath,
          );
        },
      });
      const task = await worker.addTask({ title: "Resume the session", body: TASK_BODY });
      worker.start();
      await worker.waitForReady();
      await worker.waitForOutput(/waits for claude-code's usage limit to reset/);

      const cleared = await worker.runCli(["worker", "harness", "clear-limit", "claude-code"]);
      expect(cleared.exitCode).toBe(0);
      const diagnostics = stubDiagnostics(worker, stubs, () => [
        `argv: ${JSON.stringify(recordedSpawnArgv(argvLog))}`,
      ]);
      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["deferred", "succeeded"]);
      expect(invocationCount(stubs.fallbackInvocations)).toBe(0);

      // Claude Code's print mode does not report its session id, so the worker
      // picks one (`--session-id`) and records it; the retry passes it back.
      const [first, second] = recordedSpawnArgv(argvLog);
      const flagValue = (argv: string[] | undefined, flag: string) =>
        argv?.[(argv?.indexOf(flag) ?? -2) + 1];
      const sessionId = flagValue(first, "--session-id");
      expect(sessionId, diagnostics()).toMatch(/^[0-9a-f-]{36}$/);
      expect(second).not.toContain("--session-id");
      expect(flagValue(second, "--resume"), diagnostics()).toBe(sessionId);
      expect(worker.logs).toContain(`Resuming Claude Code session ${sessionId}`);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "a usage limit printed after the agent finished keeps the finished result instead of deferring",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, invocations, agentPath }) =>
          createFinishedThenLimitStub(
            dir,
            "claude-code-finished-limit.sh",
            invocations,
            agentPath,
            { delegate: true },
          ),
      });
      const task = await worker.addTask({ title: "Finished before the limit", body: TASK_BODY });
      worker.start();
      await worker.waitForReady();
      const diagnostics = stubDiagnostics(worker, stubs);

      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["succeeded"]);
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(0);
      expect(worker.agentInvocations(), diagnostics()).toEqual([{ mode: "implement" }]);

      const branch = `feature/${task.task_key}`;
      expect(await worker.branchFile(branch, "src/greeting.ts")).toBe(
        'export const greeting = "Hello, world!";',
      );
      // The result is kept, not redone: this run never fails over or defers.
      expect(worker.logs).toContain("hit a usage limit after finishing its output");
      expect(worker.logs).not.toContain("task pipeline did not complete cleanly");
      // The limit is still recorded, so later tasks start on the fallback.
      const limits = await worker.waitFor("the primary's usage-limit window", () =>
        (worker.rateLimits()["claude-code"] ?? 0) > Date.now() ? worker.rateLimits() : undefined,
      );
      expect(limits["claude-code"]).toBeGreaterThan(Date.now());
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "prose after the result means the work continued, so the limit still defers the run",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, invocations, agentPath }) =>
          createFinishedThenLimitStub(dir, "claude-code-prose-limit.sh", invocations, agentPath, {
            delegate: false,
            trailing: "I will also double-check the remaining edge cases now.",
          }),
      });
      const task = await worker.addTask({ title: "Work continued past result", body: TASK_BODY });
      worker.start();
      await worker.waitForReady();
      const diagnostics = stubDiagnostics(worker, stubs);

      const statuses = await settleInjectedTask(worker, task, diagnostics);
      expect(statuses, diagnostics()).toEqual(["deferred", "succeeded"]);
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(1);
      expect(worker.logs).toContain("failing over to codex");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
