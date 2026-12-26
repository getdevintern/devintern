/**
 * `devintern worker advise` on a workspace with seeded history: the finding is
 * reported by the CLI and `GET /api/advisor`, dismissed, and stays dismissed
 * across a worker restart and with the worker stopped. Marked as fixed, it is
 * judged by later runs only.
 *
 * Production code: `packages/code/src/lib/advisor/` and
 * `packages/code/src/lib/worker/advise-command.ts`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { waitForDashboardHealth } from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);
const AUTOMATION_ID = "e2e-audit";
const KEY = `automation-failing:${AUTOMATION_ID}`;

interface AdvisorBody {
  evaluatedAt: number;
  windowDays: number;
  findings: { key: string; status: string; metric: Record<string, unknown> }[];
  skipped: { check: string; reason: string }[];
}

/** Three failed runs of the automation in the last hours, or started at `at`. */
function seedFailedRuns(dbPath: string, at?: number): void {
  const db = new Database(dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    for (let i = 0; i < 3; i++) {
      const startedAt = at ?? Date.now() - (3 - i) * 3_600_000;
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
  "worker advise reports a failing automation, and a dismissal survives a restart",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-worker-advise-",
      dashboard: { port, tailscaleAutodetect: false },
      // Midnight on January 1st: listed, but never due during the test.
      automations: [
        { id: AUTOMATION_ID, cron: "0 0 1 1 *", prompt: "Audit the fixture.", repo: "fixture" },
      ],
    });
    const advise = async (...args: string[]): Promise<AdvisorBody> => {
      const result = await worker.runCli(["worker", "advise", ...args, "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      return singleJson<AdvisorBody>(result);
    };
    const start = async () => {
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });
    };
    try {
      await worker.prepare();
      await start();
      // Nothing recorded yet: exit 0, and every check says what it lacks.
      const empty = await advise();
      expect(empty.findings).toEqual([]);
      expect(empty.skipped).toHaveLength(7);

      seedFailedRuns(worker.dbPath);
      const found = await advise();
      expect(found.windowDays).toBe(30);
      expect(found.findings).toMatchObject([
        { key: KEY, status: "open", metric: { value: 1, count: 3, total: 3 } },
      ]);
      const text = await worker.runCli(["worker", "advise"]);
      expect(text.exitCode).toBe(0);
      expect(text.stdout).toContain(`Automation "${AUTOMATION_ID}" keeps failing`);
      expect(text.stdout).toContain(`Key:  ${KEY}`);

      const dismissed = await worker.runCli([
        "worker",
        "advise",
        "dismiss",
        KEY,
        "--reason",
        "Known outage",
      ]);
      expect(dismissed.exitCode, dismissed.stderr).toBe(0);
      expect((await advise()).findings).toEqual([]);

      const response = await fetch(`${baseUrl}/api/advisor?all=true`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as AdvisorBody;
      expect(body.findings).toMatchObject([
        { key: KEY, status: "dismissed", dismissedReason: "Known outage" },
      ]);

      await worker.stop();
      await start();
      await worker.stop();
      expect((await advise()).findings).toEqual([]);
      expect((await advise("--all")).findings).toMatchObject([{ key: KEY, status: "dismissed" }]);

      const unknown = await worker.runCli(["worker", "advise", "dismiss", "nope:all", "--json"]);
      expect(unknown.exitCode).toBe(1);
      expect(singleJson(unknown)).toMatchObject({ errorCode: "not_found" });

      const reopened = await worker.runCli(["worker", "advise", "reopen", KEY, "--json"]);
      expect(singleJson(reopened)).toMatchObject({ finding: { key: KEY, status: "open" } });
      expect((await advise()).findings).toHaveLength(1);

      const fixed = await worker.runCli(["worker", "advise", "fixed", KEY]);
      expect(fixed.exitCode, fixed.stderr).toBe(0);
      expect(fixed.stdout).toContain(`${KEY} is now marked as fixed`);
      expect((await advise()).findings).toEqual([]);
      const listed = await worker.runCli(["worker", "advise", "--all"]);
      expect(listed.stdout).toContain("keeps failing (fixed)");
      expect(listed.stdout).toMatch(/Marked as fixed: \d{4}-\d\d-\d\d, 0 later runs so far/);

      seedFailedRuns(worker.dbPath, Date.now());
      expect((await advise()).findings).toMatchObject([
        { key: KEY, status: "open", metric: { value: 1, count: 3, total: 3 } },
      ]);
      const returned = await worker.runCli(["worker", "advise"]);
      expect(returned.stdout).toContain("It came back after being marked as fixed on ");

      const unmarked = await worker.runCli(["worker", "advise", "reopen", KEY, "--json"]);
      expect(singleJson(unmarked)).toMatchObject({
        finding: { status: "open", metric: { count: 6, total: 6 } },
      });
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
