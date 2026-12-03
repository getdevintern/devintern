/**
 * `worker task update`, `worker task show`, and `worker harness clear-limit`
 * against the built CLI and a real worker workspace (no daemon needed).
 *
 * Asserts the `--json` shapes, exit codes, and that a long brief is returned in
 * full by `task show` while the queue view stays clipped.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import type { WorkerAddResult } from "../../helpers/worker";
import { cliQueue, singleJson } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

interface AddJson {
  id: number;
  taskKey: string;
  status: string;
}

interface ShowJson {
  taskKey: string;
  body: string;
  status: string;
  editCount: number;
  edits: Array<{ actor: string; previousTitle: string; previousBody: string }>;
  dependsOn: Array<{ key: string; state: string }>;
  agent?: { harness?: string };
  resumable: boolean;
  resumableReason: string;
}

interface UpdateJson {
  taskKey: string;
  outcome: string;
  message: string;
  editCount: number;
  dependsOn?: string[];
  dependencyState?: string;
}

function cli(worker: WorkerFixture, args: string[]): Promise<WorkerAddResult> {
  return worker.runCli(args);
}

cliTest(
  "task update edits pending work, task show returns the full brief, and clear-limit updates the window",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const longBody = `${"Detailed context line.\n".repeat(400)}End of the brief.`;
      const dependency = await worker.runAdd(["--title", "Dependency task", "--json"]);
      expect(dependency.exitCode, dependency.stderr).toBe(0);
      const dep = singleJson<AddJson>(dependency);
      const queued = await worker.runAdd([
        "--title",
        "Editable task",
        "--body",
        longBody,
        "--json",
      ]);
      expect(queued.exitCode, queued.stderr).toBe(0);
      const task = singleJson<AddJson>(queued);

      // The queue view clips the body; task show returns it in full.
      const queue = await cliQueue(worker);
      const queuedItem = queue.items.find((item) => item.taskKey === task.taskKey);
      expect(queuedItem?.bodyTruncated).toBe(true);

      const showBefore = await cli(worker, ["worker", "task", "show", task.taskKey, "--json"]);
      expect(showBefore.exitCode, showBefore.stderr).toBe(0);
      expect(singleJson<ShowJson>(showBefore)).toMatchObject({
        taskKey: task.taskKey,
        body: longBody,
        status: "pending",
        editCount: 0,
        resumable: false,
      });

      const update = await cli(worker, [
        "worker",
        "task",
        "update",
        task.taskKey,
        "--title",
        "Edited task",
        "--after",
        dep.taskKey,
        "--harness",
        "claude-code",
        "--json",
      ]);
      expect(update.exitCode, update.stderr).toBe(0);
      expect(singleJson<UpdateJson>(update)).toMatchObject({
        taskKey: task.taskKey,
        outcome: "updated",
        editCount: 1,
        dependsOn: [dep.taskKey],
        dependencyState: "waiting",
      });

      const showAfter = await cli(worker, ["worker", "task", "show", task.taskKey, "--json"]);
      const details = singleJson<ShowJson>(showAfter);
      expect(details.editCount).toBe(1);
      expect(details.body).toBe(longBody);
      expect(details.edits[0]).toMatchObject({
        actor: "cli",
        previousTitle: "Editable task",
      });
      expect(details.dependsOn).toEqual([
        expect.objectContaining({ key: dep.taskKey, state: "pending" }),
      ]);
      expect(details.agent?.harness).toBe("claude-code");

      // Editing an unknown key exits non-zero without a result object.
      const missing = await cli(worker, [
        "worker",
        "task",
        "update",
        "local-no-such-task",
        "--title",
        "Nope",
        "--json",
      ]);
      expect(missing.exitCode).toBe(1);
      expect(singleJson<UpdateJson>(missing).outcome).toBe("not_found");

      // No worker: clear-limit only updates the persisted window.
      const queueDb = new Database(worker.dbPath);
      queueDb.run(
        "CREATE TABLE IF NOT EXISTS webhook_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
      );
      queueDb.run("INSERT OR REPLACE INTO webhook_meta (key, value) VALUES (?, ?)", [
        "rate_limit:codex",
        String(Date.now() + 60_000),
      ]);
      queueDb.close();
      expect(worker.rateLimits().codex).toBeGreaterThan(Date.now());
      const cleared = await cli(worker, ["worker", "harness", "clear-limit", "codex", "--json"]);
      expect(cleared.exitCode, cleared.stderr).toBe(0);
      expect(singleJson(cleared)).toMatchObject({
        harness: "codex",
        cleared: true,
        workerRunning: false,
      });
      expect(worker.rateLimits().codex).toBeUndefined();

      const unknownHarness = await cli(worker, [
        "worker",
        "harness",
        "clear-limit",
        "not-a-harness",
        "--json",
      ]);
      expect(unknownHarness.exitCode).toBe(1);
      expect(unknownHarness.stdout).toContain("cleared");
      expect(unknownHarness.stderr).toContain("unknown harness");
    } finally {
      await worker.dispose();
    }
  },
  120_000,
);
