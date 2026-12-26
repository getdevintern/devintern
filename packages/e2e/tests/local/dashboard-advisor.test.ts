/**
 * Dismissing an advisor finding from the worker's dashboard: the finding is
 * listed, dismissed with a reason, hidden from the open list for the CLI too,
 * still dismissed after a worker restart, reopened, and marked as fixed. No notification is
 * raised for it.
 *
 * Production code: `packages/code/src/lib/observability/dashboard-advisor.ts`
 * and `packages/code/src/lib/advisor/`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  dashboardWriteHeaders,
  listNotifications,
  waitForDashboardHealth,
} from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);
const AUTOMATION_ID = "e2e-audit";
const KEY = `automation-failing:${AUTOMATION_ID}`;

interface AdvisorBody {
  checkCount: number;
  findings: { key: string; status: string; dismissedReason?: string }[];
  skipped: { check: string; key?: string; reason: string }[];
}

/** Three failed runs of the automation in the last hours. */
function seedFailedRuns(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    for (let i = 0; i < 3; i++) {
      const startedAt = Date.now() - (3 - i) * 3_600_000;
      db.run(
        `INSERT INTO runs (origin, automation_id, repo, status, outcome_reason, started_at, finished_at)
         VALUES ('scheduled', ?, 'fixture', 'failed', 'agent failed', ?, ?)`,
        [AUTOMATION_ID, startedAt, startedAt + 60_000],
      );
    }
  } finally {
    db.close();
  }
}

test.skipIf(!builtCli)(
  "a finding dismissed in the dashboard stays dismissed until it is reopened",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-dashboard-advisor-",
      dashboard: { port, tailscaleAutodetect: false },
      // Midnight on January 1st: listed, but never due during the test.
      automations: [
        { id: AUTOMATION_ID, cron: "0 0 1 1 *", prompt: "Audit the fixture.", repo: "fixture" },
      ],
    });
    const start = async () => {
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });
    };
    const findings = async (query = "") => {
      const response = await fetch(`${baseUrl}/api/advisor${query}`);
      expect(response.status, worker.tail()).toBe(200);
      return (await response.json()) as AdvisorBody;
    };
    const act = async (key: string, action: "dismiss" | "fixed" | "reopen", body: unknown = {}) => {
      const response = await fetch(
        `${baseUrl}/api/advisor/findings/${encodeURIComponent(key)}/${action}`,
        {
          method: "POST",
          headers: dashboardWriteHeaders(baseUrl),
          body: JSON.stringify(body),
        },
      );
      return { status: response.status, body: await response.json() };
    };
    try {
      await worker.prepare();
      await start();
      const empty = await findings();
      expect(empty.findings).toEqual([]);
      expect(empty.skipped.filter((item) => !item.key)).toHaveLength(empty.checkCount);

      seedFailedRuns(worker.dbPath);
      expect((await findings()).findings).toMatchObject([{ key: KEY, status: "open" }]);
      expect((await listNotifications(baseUrl)).notifications).toEqual([]);

      expect(await act(KEY, "dismiss", { reason: "Known outage" })).toMatchObject({
        status: 200,
        body: { finding: { key: KEY, status: "dismissed", dismissedReason: "Known outage" } },
      });
      expect((await findings()).findings).toEqual([]);
      const cli = await worker.runCli(["worker", "advise", "--all", "--json"]);
      expect(cli.exitCode, cli.stderr).toBe(0);
      expect(singleJson<AdvisorBody>(cli).findings).toMatchObject([
        { key: KEY, status: "dismissed", dismissedReason: "Known outage" },
      ]);

      await worker.stop();
      await start();
      expect((await findings("?all=true")).findings).toMatchObject([
        { key: KEY, status: "dismissed" },
      ]);

      expect((await act("nope:all", "dismiss")).status).toBe(404);
      expect((await act("nope:all", "reopen")).status).toBe(404);
      expect(await act(KEY, "reopen")).toMatchObject({
        status: 200,
        body: { finding: { key: KEY, status: "open" } },
      });
      expect((await findings()).findings).toHaveLength(1);

      expect(await act(KEY, "fixed")).toMatchObject({
        status: 200,
        body: { finding: { key: KEY, status: "fixed", laterRuns: 0 } },
      });
      expect((await findings()).findings).toEqual([]);
      expect((await findings("?all=true")).findings).toMatchObject([{ key: KEY, status: "fixed" }]);
      expect((await act("nope:all", "fixed")).status).toBe(404);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
