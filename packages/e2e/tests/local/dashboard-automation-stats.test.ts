/**
 * What each automation did, in the stats of the built CLI and the
 * worker-embedded dashboard.
 *
 * Production behavior under test (`packages/code/src/lib`):
 * `state/run-automation-work.ts` (runs and delegated tasks) and
 * `observability/dashboard-automation-stats.ts` (`stats.automations`).
 */

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  dashboardBaseUrl,
  dashboardWriteHeaders,
  waitForDashboardHealth,
} from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { cliStats, singleJson } from "../../helpers/worker-cli-state";
import type { CliStats } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);
const AUTOMATION_ID = "e2e-automation-stats";

test.skipIf(!builtCli)(
  "stats report an automation's runs, run time, and delegated tasks",
  async () => {
    const port = await freePort();
    const baseUrl = dashboardBaseUrl("127.0.0.1", port);
    const worker = new WorkerFixture({
      dashboard: { port },
      automations: [
        {
          id: AUTOMATION_ID,
          // Never due during a test: the only run is the manual one.
          cron: "0 0 1 1 *",
          prompt: "Change the greeting to Hello, world! and run bun test.",
          repo: "fixture",
          openPr: false,
        },
      ],
    });
    const apiStats = async (window: string): Promise<CliStats> => {
      const response = await fetch(`${baseUrl}/api/stats?window=${window}`);
      expect(response.status).toBe(200);
      return (await response.json()) as CliStats;
    };
    try {
      await worker.prepare();
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });
      expect((await apiStats("all")).stats).not.toHaveProperty("automations");

      const started = await fetch(`${baseUrl}/api/automations/${AUTOMATION_ID}/run`, {
        method: "POST",
        headers: dashboardWriteHeaders(baseUrl),
      });
      expect(started.status).toBe(202);
      const run = await worker.waitForAutomationRun(AUTOMATION_ID);
      expect(run.status, worker.tail()).toBe("succeeded");

      const added = await worker.runAdd([
        "--repo",
        worker.repoName,
        "--title",
        "Delegated by the automation",
        "--body",
        "Change the greeting to Hello, world! and run bun test.",
        "--parent-run",
        String(run.id),
        "--json",
      ]);
      expect(added.exitCode, added.stderr).toBe(0);
      const { taskKey } = singleJson<{ taskKey: string }>(added);
      const task = worker.injectedRows().find((row) => row.task_key === taskKey);
      // Its own run is not one of the automation's.
      expect((await worker.waitForSettled(task!.id)).task.status, worker.tail()).toBe("done");

      const expected = [
        {
          id: AUTOMATION_ID,
          runs: 1,
          failed: 0,
          escalated: 0,
          prs: 0,
          mergedPrs: 0,
          tasks: 1,
          runMs: run.finished_at! - run.started_at,
        },
      ];
      for (const window of ["7d", "all"]) {
        expect((await apiStats(window)).stats?.automations).toEqual(expected);
        expect((await cliStats(worker, window)).stats?.automations).toEqual(expected);
      }
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
