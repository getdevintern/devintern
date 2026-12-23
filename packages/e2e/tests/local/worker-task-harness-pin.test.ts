/**
 * A task pinned to one harness (`worker task update --harness`) on a worker
 * with a `claude-code,codex` failover chain.
 *
 * Drives the real built CLI and `devintern worker` daemon. Every harness is a
 * local stub that records its argv, so no agent CLI, account, model call, or
 * network access is involved.
 */

import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordedArgv, writeArgvRecorder } from "../../helpers/argv-recorder";
import {
  argvLines,
  cliPathKey,
  installRecorder,
  modelOf,
  REPO_HARNESS_BODY,
  useWorkerChain,
} from "../../helpers/repo-harness";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const cliTest = test.skipIf(!existsSync(cliPath));

/** Argv of the spawns that carried the task's prompt (CLI probes do not). */
const spawnsFor = (log: string, title: string): string[] =>
  argvLines(log).filter((line) => line.includes(title));

/** Task branches pushed to the bare remote. */
const featureBranches = async (worker: WorkerFixture): Promise<string[]> =>
  (await worker.remoteBranches()).filter((branch) => branch.startsWith("feature/"));

/** Pin a queued task with the CLI. */
async function pin(worker: WorkerFixture, taskKey: string, args: string[]): Promise<void> {
  const result = await worker.runCli(["worker", "task", "update", taskKey, ...args, "--json"]);
  expect(result.exitCode, result.stderr).toBe(0);
}

/** A codex stub that records its argv, reports a usage limit, and exits 1. */
function installRecordingLimiter(worker: WorkerFixture): string {
  const limit = join(worker.root, "codex-limit.ts");
  // One write: the CLI latches the first chunk that matches a usage limit.
  writeFileSync(
    limit,
    'process.stderr.write("Claude usage limit reached\\nresets in 1 hour\\n");\nprocess.exit(1);\n',
  );
  const stub = join(worker.root, "codex-recorder.ts");
  const log = join(worker.root, "codex-argv.jsonl");
  writeArgvRecorder(stub, limit, log);
  worker.env[cliPathKey("codex")] = stub;
  return log;
}

cliTest(
  "a pinned task runs on its harness with its model; an unpinned one uses the chain",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-task-pin-" });
    try {
      await worker.prepare();
      useWorkerChain(worker, "claude-code,codex");
      worker.env.AGENT_MODEL = "worker-model";
      const claude = installRecorder(worker, "claude-code");
      const codex = installRecorder(worker, "codex");

      const pinned = await worker.addTask({ title: "Pinned task", body: REPO_HARNESS_BODY });
      const unpinned = await worker.addTask({ title: "Chain task", body: REPO_HARNESS_BODY });
      await pin(worker, pinned.task_key, ["--harness", "codex", "--model", "pinned-model"]);
      worker.start();
      await worker.waitForReady();
      const settledPinned = await worker.waitForSettled(pinned.id);
      const settledUnpinned = await worker.waitForSettled(unpinned.id);
      const diagnostics = () =>
        [
          `claude argv: ${JSON.stringify(recordedArgv(claude))}`,
          `codex argv: ${JSON.stringify(recordedArgv(codex))}`,
          worker.tail(),
        ].join("\n");

      expect(settledPinned.task.status, diagnostics()).toBe("done");
      expect(settledUnpinned.task.status, diagnostics()).toBe("done");

      expect(spawnsFor(codex, "Pinned task"), diagnostics()).toHaveLength(1);
      expect(spawnsFor(claude, "Pinned task"), diagnostics()).toHaveLength(0);
      expect(spawnsFor(claude, "Chain task"), diagnostics()).toHaveLength(1);
      expect(spawnsFor(codex, "Chain task"), diagnostics()).toHaveLength(0);

      const codexArgv = recordedArgv(codex).find((argv) => argv.join(" ").includes("Pinned task"));
      expect(modelOf(codexArgv!), diagnostics()).toBe("pinned-model");
      const claudeArgv = recordedArgv(claude).find((argv) => argv.join(" ").includes("Chain task"));
      expect(modelOf(claudeArgv!), diagnostics()).toBe("worker-model");

      expect(settledPinned.runs.map((run) => [run.status, run.harness])).toEqual([
        ["succeeded", "codex"],
      ]);
      expect(settledUnpinned.runs.map((run) => [run.status, run.harness])).toEqual([
        ["succeeded", "claude-code"],
      ]);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);

cliTest(
  "a usage-limited pinned task waits and never falls back; unpinned work continues",
  async () => {
    const worker = new WorkerFixture({ rootPrefix: "devintern-e2e-task-pin-limit-" });
    try {
      await worker.prepare();
      useWorkerChain(worker, "claude-code,codex");
      const claude = installRecorder(worker, "claude-code");
      const codex = installRecordingLimiter(worker);

      const pinned = await worker.addTask({ title: "Pinned task", body: REPO_HARNESS_BODY });
      await pin(worker, pinned.task_key, ["--harness", "codex"]);
      worker.start();
      await worker.waitForReady();
      const diagnostics = () =>
        [
          `claude argv: ${JSON.stringify(recordedArgv(claude))}`,
          `codex argv: ${JSON.stringify(recordedArgv(codex))}`,
          `pinned row: ${JSON.stringify(worker.injectedTask(pinned.id))}`,
          `pinned runs: ${JSON.stringify(worker.runRecords(pinned.task_key))}`,
          `rate limits: ${JSON.stringify(worker.rateLimits())}`,
          worker.tail(),
        ].join("\n");

      // The limited run is deferred for a minute; the next claim finds the
      // recorded limit, holds the row until it ends, and logs the wait.
      await worker.waitForOutput(
        new RegExp(`${pinned.task_key} waits for codex's usage limit to reset`),
        100_000,
      );
      const resetsAt = worker.rateLimits().codex!;
      expect(resetsAt, diagnostics()).toBeGreaterThan(Date.now() + 5 * 60_000);
      expect(worker.injectedTask(pinned.id)?.status, diagnostics()).toBe("pending");
      expect(worker.injectedDeferral(pinned.id)?.not_before, diagnostics()).toBe(resetsAt);
      expect(await featureBranches(worker), diagnostics()).toEqual([]);

      // Queued work behind the held task still runs, on the chain's primary.
      const unpinned = await worker.addTask({ title: "Chain task", body: REPO_HARNESS_BODY });
      const settled = await worker.waitForSettled(unpinned.id);
      expect(settled.task.status, diagnostics()).toBe("done");
      expect(
        settled.runs.map((run) => [run.status, run.harness]),
        diagnostics(),
      ).toEqual([["succeeded", "claude-code"]]);
      expect(spawnsFor(claude, "Chain task"), diagnostics()).toHaveLength(1);

      expect(worker.injectedTask(pinned.id)?.status, diagnostics()).toBe("pending");
      expect(spawnsFor(codex, "Pinned task"), diagnostics()).toHaveLength(1);
      expect(spawnsFor(claude, "Pinned task"), diagnostics()).toHaveLength(0);
      expect(
        worker.runRecords(pinned.task_key).map((run) => [run.status, run.harness]),
        diagnostics(),
      ).toEqual([["deferred", "codex"]]);
      expect(await featureBranches(worker), diagnostics()).toEqual([
        `feature/${unpinned.task_key}`,
      ]);
      expect(worker.logs).not.toContain("failing over to claude-code");

      // Clearing the limit releases the held task without a restart.
      writeArgvRecorder(worker.env[cliPathKey("codex")]!, join(worker.root, "agent.ts"), codex);
      const cleared = await worker.runCli(["worker", "harness", "clear-limit", "codex", "--json"]);
      expect(cleared.exitCode, cleared.stderr).toBe(0);
      const released = await worker.waitForSettled(pinned.id);
      expect(released.task.status, diagnostics()).toBe("done");
    } finally {
      await worker.dispose();
    }
  },
  240_000,
);
