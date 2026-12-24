/**
 * Offline coverage for runs whose job process died without closing its row.
 *
 * The deterministic agent kills its own pipeline process after leaving an
 * uncommitted edit. The worker must settle the run failed with the process
 * death reason, report it through `worker task show` and the dashboard API,
 * and keep the uncommitted work resumable through `worker add --resume`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DashboardFixture } from "../../helpers/dashboard";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const cliTest = test.skipIf(!existsSync(cliPath));

cliTest(
  "a worker task whose agent kills its pipeline process fails, settles its run, and resumes",
  async () => {
    const worker = new WorkerFixture();
    let dashboard: DashboardFixture | undefined;
    try {
      await worker.prepare();
      const killOnce = join(worker.root, "kill-pipeline-once");
      writeFileSync(killOnce, "1");
      worker.env.E2E_AGENT_MODE = "kill-pipeline";
      worker.env.E2E_KILL_PIPELINE_ONCE_FILE = killOnce;
      const task = await worker.addTask({
        title: "Pipeline dies mid-run",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();

      const failed = await worker.waitForSettled(task.id, 60_000);
      expect(failed.task.status).toBe("failed");
      expect(failed.task.message ?? "").toContain("the task process died (SIGKILL)");
      expect(failed.runs).toHaveLength(1);
      const failedRun = failed.runs[0]!;
      expect(failedRun.status).toBe("failed");
      expect(failedRun.outcome_reason ?? "").toContain("the task process died (SIGKILL)");
      expect(failedRun.outcome_class).toBe("agent");
      expect(existsSync(killOnce)).toBe(false);

      const shown = await worker.runCli(["worker", "task", "show", task.task_key, "--json"]);
      expect(shown.exitCode, shown.stderr).toBe(0);
      const details = singleJson<{
        status: string;
        resumable: boolean;
        runs: Array<{ id: number; status: string; outcomeReason?: string }>;
      }>(shown);
      expect(details.status).toBe("failed");
      expect(details.resumable, details.runs.length ? JSON.stringify(details.runs) : "").toBe(true);
      expect(details.runs.at(-1)?.status).toBe("failed");

      dashboard = await DashboardFixture.start(worker, { args: ["--no-tailscale-autodetect"] });
      const taskResponse = await fetch(
        `${dashboard.baseUrl}/api/tasks/${encodeURIComponent(task.task_key)}`,
      );
      expect(taskResponse.status).toBe(200);
      const taskBody = (await taskResponse.json()) as {
        status: string;
        runs: Array<{ id: number; status: string }>;
      };
      expect(taskBody.status).toBe("failed");
      expect(taskBody.runs.at(-1)?.status).toBe("failed");

      const runResponse = await fetch(`${dashboard.baseUrl}/api/runs/${failedRun.id}`);
      expect(runResponse.status).toBe(200);
      const runBody = (await runResponse.json()) as {
        run: { status: string; outcomeReason?: string; stepActive?: boolean };
      };
      expect(runBody.run.status).toBe("failed");
      expect(runBody.run.outcomeReason ?? "").toContain("the task process died (SIGKILL)");
      expect(runBody.run.stepActive).toBe(false);

      // The uncommitted edit was preserved so the task can be resumed.
      const resumed = await worker.runAdd(["--resume", task.task_key, "--json"]);
      expect(resumed.exitCode, resumed.stderr).toBe(0);
      expect(singleJson(resumed)).toMatchObject({
        id: task.id,
        taskKey: task.task_key,
        status: "pending",
      });

      const settled = await worker.waitForSettled(task.id, 90_000);
      expect(settled.task.status).toBe("done");
      expect(settled.runs).toHaveLength(2);
      const resumedRun = settled.runs[1]!;
      expect(resumedRun.status).toBe("succeeded");
      expect(resumedRun.branch).toBe(failedRun.branch);
      expect(await worker.branchFile(failedRun.branch!, "src/dead-run-marker.ts")).toContain(
        "preserved",
      );
    } finally {
      await dashboard?.stop();
      await worker.dispose();
    }
  },
  240_000,
);

cliTest(
  "worker cancel settles a dead open run on a finished task but not a live one",
  async () => {
    const worker = new WorkerFixture();
    try {
      await worker.prepare();
      const warmup = await worker.addTask({
        title: "Warmup",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      await worker.waitForReady();
      expect((await worker.waitForSettled(warmup.id, 60_000)).task.status).toBe("done");
      await worker.stop();

      const deadTask = await worker.addTask({
        title: "Finished with a dead open run",
        body: "Change the greeting.",
      });
      const liveTask = await worker.addTask({
        title: "Finished with a live open run",
        body: "Change the greeting.",
      });
      const deadPid = spawnSync("/bin/true").pid!;
      const db = new Database(worker.dbPath);
      try {
        const markFinished = db.query(
          "UPDATE injected_tasks SET status = 'failed', finished_at = ? WHERE id = ?",
        );
        markFinished.run(Date.now(), deadTask.id);
        markFinished.run(Date.now(), liveTask.id);
        const insertRun = db.query(
          `INSERT INTO runs (origin, task_key, tracker, repo, status, started_at, owner_pid, owner_started_at)
           VALUES ('local', ?, 'local', 'fixture', 'in_progress', ?, ?, NULL)`,
        );
        insertRun.run(deadTask.task_key, Date.now(), deadPid);
        insertRun.run(liveTask.task_key, Date.now(), process.pid);
      } finally {
        db.close();
      }

      const deadCancel = await worker.runCli(["worker", "cancel", deadTask.task_key, "--json"]);
      expect(deadCancel.exitCode).toBe(1);
      expect(singleJson(deadCancel)).toMatchObject({ outcome: "already_finished" });
      const liveCancel = await worker.runCli(["worker", "cancel", liveTask.task_key, "--json"]);
      expect(liveCancel.exitCode).toBe(1);
      expect(singleJson(liveCancel)).toMatchObject({ outcome: "already_finished" });

      const check = new Database(worker.dbPath);
      try {
        const statusOf = (taskKey: string) =>
          (check
            .query(
              "SELECT status, outcome_reason FROM runs WHERE task_key = ? ORDER BY id DESC LIMIT 1",
            )
            .get(taskKey) as { status: string; outcome_reason: string | null } | null) ?? null;
        expect(statusOf(deadTask.task_key)).toMatchObject({
          status: "failed",
          outcome_reason: "the task process died (SIGKILL)",
        });
        expect(statusOf(liveTask.task_key)?.status).toBe("in_progress");
      } finally {
        check.close();
      }
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
