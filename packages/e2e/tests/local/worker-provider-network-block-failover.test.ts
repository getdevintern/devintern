/**
 * A provider that refuses claude-code's network (HTTP 403) on a worker with a
 * `claude-code,codex` chain.
 *
 * Drives the real built `devintern worker` daemon. Both harnesses are shell
 * stubs; no real agent CLI, account, model call, or network access is involved.
 * The 5 minute cooldown has no override, so the return to claude-code is not
 * covered.
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  configureFailover,
  createQuotingStub,
  createProviderBlockedStub,
  invocationCount,
  PARTIAL_EDIT,
  settleInjectedTask,
  stubDiagnostics,
} from "../../helpers/harness-stubs";
import { REPO_HARNESS_BODY } from "../../helpers/repo-harness";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

const history = (worker: WorkerFixture, taskKey: string) =>
  worker.runRecords(taskKey).map(({ status, harness }) => [status, harness]);

cliTest(
  "a refused task moves to the next harness with its work, and later tasks skip the blocked one",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-network-failover-" });
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, invocations }) =>
          createProviderBlockedStub(dir, "claude-code-refused.sh", invocations, {
            partialWork: true,
          }),
      });
      const diagnostics = stubDiagnostics(worker, stubs, () => [
        `runs: ${JSON.stringify(worker.runRecords())}`,
      ]);

      const first = await worker.addTask({ title: "Refused task", body: REPO_HARNESS_BODY });
      worker.start();
      await worker.waitForReady();
      expect(await settleInjectedTask(worker, first, diagnostics)).toEqual([
        "deferred",
        "succeeded",
      ]);
      expect(history(worker, first.task_key), diagnostics()).toEqual([
        ["deferred", "claude-code"],
        ["succeeded", "codex"],
      ]);
      const [deferred] = worker.runRecords(first.task_key);
      expect(deferred!.outcome_reason, diagnostics()).toContain("refused the network");
      // The refused run's edit is delivered along with the next harness's change.
      const branch = `feature/${first.task_key}`;
      expect(await worker.branchFile(branch, "README.md"), diagnostics()).toContain(PARTIAL_EDIT);
      expect(await worker.branchFile(branch, "src/greeting.ts"), diagnostics()).toContain(
        "Hello, world!",
      );
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(1);

      const second = await worker.addTask({ title: "Next task", body: REPO_HARNESS_BODY });
      expect(await settleInjectedTask(worker, second, diagnostics)).toEqual(["succeeded"]);
      expect(history(worker, second.task_key), diagnostics()).toEqual([["succeeded", "codex"]]);
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(2);
      expect(worker.logs).not.toContain("Posted a failure comment");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "a successful run that only quotes the refusal text is not treated as blocked",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-network-quote-" });
    try {
      await worker.prepare();
      const stubs = configureFailover(worker, {
        primaryStub: ({ dir, invocations, agentPath }) =>
          createQuotingStub(dir, "claude-code-quoting.sh", invocations, agentPath),
      });
      const diagnostics = stubDiagnostics(worker, stubs, () => [
        `runs: ${JSON.stringify(worker.runRecords())}`,
      ]);

      const task = await worker.addTask({ title: "Quoting task", body: REPO_HARNESS_BODY });
      worker.start();
      await worker.waitForReady();
      expect(await settleInjectedTask(worker, task, diagnostics)).toEqual(["succeeded"]);
      expect(history(worker, task.task_key), diagnostics()).toEqual([["succeeded", "claude-code"]]);
      expect(invocationCount(stubs.primaryInvocations), diagnostics()).toBe(1);
      expect(invocationCount(stubs.fallbackInvocations), diagnostics()).toBe(0);
      expect(worker.logs).not.toContain("refused the network for");
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
