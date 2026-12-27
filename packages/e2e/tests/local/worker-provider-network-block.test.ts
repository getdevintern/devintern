/**
 * An AI provider that refuses the worker host's network (HTTP 403) must defer
 * the job instead of failing it or relaunching the agent on every poll.
 *
 * Drives the real built `devintern worker` daemon with a shell stub in place of
 * Claude Code that reports the refusal as its final stream-json result. No real
 * agent CLI, account, or network access is involved.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProviderBlockedStub, invocationCount } from "../../helpers/harness-stubs";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

cliTest(
  "a refused network defers a markdown task without failing or relaunching it",
  async () => {
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-worker-network-block-",
      workspaceTomlExtra: ['task_query = "status=todo"', "poll_interval = 1"].join("\n"),
    });
    try {
      await worker.prepare();
      const tasksDir = join(worker.root, "markdown-tasks");
      mkdirSync(tasksDir, { recursive: true });
      worker.env.MARKDOWN_TASKS_DIR = tasksDir;
      const taskFile = join(tasksDir, "task-1.md");
      writeFileSync(taskFile, "---\nstatus: todo\n---\n# Change the greeting\n\nDo it.\n");

      const invocations = join(worker.root, "blocked-agent-invocations.log");
      worker.env.AGENT_CLI_PATH = createProviderBlockedStub(
        worker.root,
        "blocked-agent.sh",
        invocations,
      );
      const diagnostics = () =>
        `${worker.tail()}\nruns: ${JSON.stringify(worker.runRecords(), null, 2)}`;

      worker.start();
      await worker.waitForReady();

      const deferred = await worker.waitFor(
        "the blocked run to be deferred",
        () => {
          const runs = worker.runRecords();
          return runs.length === 1 && runs[0]!.status === "deferred" ? runs[0] : undefined;
        },
        45_000,
      );
      expect(deferred.outcome_reason, diagnostics()).toContain("refused the network");
      await worker.waitForOutput(
        /check your VPN, proxy or region/i,
        15_000,
        "the worker log naming the cause",
      );
      await worker.waitFor(
        "the task file to be back at todo",
        () => (/^status:\s*todo$/m.test(readFileSync(taskFile, "utf8")) ? true : undefined),
        15_000,
      );

      // Several poll intervals later the agent has not been started again.
      await Bun.sleep(5_000);
      expect(invocationCount(invocations), diagnostics()).toBe(1);
      expect(worker.runRecords(), diagnostics()).toHaveLength(1);
      expect(worker.tail(), diagnostics()).not.toContain("Posted a failure comment");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
