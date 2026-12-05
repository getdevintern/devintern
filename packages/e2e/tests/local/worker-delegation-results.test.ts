/**
 * Delegation results against the built CLI and a running worker: the
 * structured `result` on `worker add --wait --json` and `worker task show
 * --json`, and `worker wait` with its `--json` shape and exit codes.
 *
 * The fixture remote is a local bare repository, so runs push their branch
 * without opening a PR (`branch_pushed`).
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

interface TaskResultJson {
  outcome: string;
  branch?: string;
  runId?: number;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  verification: string[];
  error?: string;
}

interface SettledJson {
  taskKey: string;
  status: string;
  deduplicated: boolean;
  result: TaskResultJson;
}

interface WaitJson {
  tasks: Array<{ taskKey: string; status: string; result?: TaskResultJson; error?: string }>;
  timedOut: boolean;
  unknown?: string[];
  errorCode?: string;
  nextSteps?: Array<{ id: string; command: string }>;
}

cliTest(
  "worker add --wait, task show, and worker wait report the structured result",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const keepalive = await worker.addTask({
        title: "Keep the worker alive",
        body: "Make the greeting friendlier.",
      });
      worker.start();
      await worker.waitForReady();
      expect((await worker.waitForSettled(keepalive.id)).task.status).toBe("done");

      const added = await worker.runAdd([
        "--repo",
        worker.repoName,
        "--title",
        "Delegated result",
        "--body",
        "Change the greeting to Hello, world!",
        "--wait",
        "--json",
      ]);
      expect(added.exitCode, added.stderr).toBe(0);
      const settled = singleJson<SettledJson>(added);
      expect(settled).toMatchObject({ status: "done", deduplicated: false });
      expect(settled.result).toMatchObject({
        outcome: "branch_pushed",
        branch: `feature/${settled.taskKey}`,
        verification: expect.any(Array),
      });
      const [run] = worker.runRecords(settled.taskKey);
      expect(settled.result.runId).toBe(run!.id);
      expect(settled.result.durationMs).toBe(
        settled.result.finishedAt! - settled.result.startedAt!,
      );

      const shown = await worker.runCli(["worker", "task", "show", settled.taskKey, "--json"]);
      expect(shown.exitCode, shown.stderr).toBe(0);
      expect(singleJson<{ result: TaskResultJson }>(shown).result).toEqual(settled.result);

      const human = await worker.runCli(["worker", "task", "show", settled.taskKey]);
      expect(human.stdout).toContain("Outcome: branch pushed (no PR)");

      const first = await worker.addTask({
        title: "Wait one",
        body: "Make the greeting friendlier.",
      });
      const second = await worker.addTask({ title: "Wait two", body: "Make the greeting louder." });
      const waited = await worker.runCli([
        "worker",
        "wait",
        first.task_key,
        second.task_key,
        "--json",
      ]);
      expect(waited.exitCode, waited.stderr).toBe(0);
      const all = singleJson<WaitJson>(waited);
      expect(all.timedOut).toBe(false);
      expect(all.tasks.map((task) => [task.taskKey, task.status])).toEqual([
        [first.task_key, "done"],
        [second.task_key, "done"],
      ]);
      expect(all.tasks.every((task) => task.result?.outcome === "branch_pushed")).toBe(true);
      expect(waited.stderr).toContain("Waiting for 2 tasks");

      const unknown = await worker.runCli([
        "worker",
        "wait",
        first.task_key,
        "local-does-not-exist",
        "--json",
      ]);
      expect(unknown.exitCode).toBe(2);
      expect(unknown.stderr).toContain("Unknown ad-hoc task key: local-does-not-exist");
      expect(singleJson<WaitJson>(unknown).unknown).toEqual(["local-does-not-exist"]);
      expect(singleJson<WaitJson>(unknown).errorCode).toBe("not_found");

      // Without a worker, a cancelled task exits 3 and a pending one fails fast.
      await worker.stop();
      const cancelled = await worker.addTask({ title: "Withdrawn", body: "Never runs." });
      const cancel = await worker.runCli(["worker", "cancel", cancelled.task_key]);
      expect(cancel.exitCode, cancel.stderr).toBe(0);
      const cancelWait = await worker.runCli(["worker", "wait", cancelled.task_key, "--json"]);
      expect(cancelWait.exitCode).toBe(3);
      expect(singleJson<WaitJson>(cancelWait).tasks[0]).toMatchObject({
        status: "cancelled",
        result: { outcome: "cancelled" },
      });
      expect(singleJson<WaitJson>(cancelWait).errorCode).toBe("task_cancelled");

      const orphan = await worker.addTask({ title: "Orphan", body: "No worker." });
      const orphanWait = await worker.runCli(["worker", "wait", orphan.task_key, "--json"]);
      expect(orphanWait.exitCode).toBe(1);
      expect(singleJson<WaitJson>(orphanWait).tasks[0]).toEqual({
        taskKey: orphan.task_key,
        status: "failed",
        error: "The worker stopped before the task finished.",
      });
      const orphanJson = singleJson<WaitJson>(orphanWait);
      expect(orphanJson.errorCode).toBe("no_worker");
      expect(orphanJson.nextSteps?.[0]?.command).toMatch(
        /devintern worker service (start|install)/,
      );
    } finally {
      await worker.dispose();
    }
  },
  300_000,
);
