/**
 * What an automation added from a pack delivered, in the dashboard API and
 * `devintern worker advise`, with the counts of the stats; and pausing an
 * automation without results, which the running worker applies at once.
 *
 * Production code: `packages/code/src/lib/advisor/automation-results.ts` and
 * `packages/code/src/lib/observability/dashboard-automation-pause.ts`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dashboardWriteHeaders, waitForDashboardHealth } from "../../helpers/dashboard";
import { freePort } from "../../helpers/webhook-server";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { cliStats, singleJson } from "../../helpers/worker-cli-state";

const builtCli = existsSync(cliPath);
const PACK = "docs-drift";
const KEY = `automation-result:${PACK}`;
const QUIET = "e2e-audit";
const FINDING = `automation-no-result:${QUIET}`;
const HOUR = 3_600_000;

interface AdvisorBody {
  findings: { key: string }[];
  results?: { key: string; status: string; addedAt: number; detail: string }[];
}

/** Insert a finished scheduled run; with a PR number, it opened that PR. */
function seedRun(
  db: Database,
  run: { automation: string; startedAt: number; pr?: number; agentMs?: number },
): void {
  const url = run.pr ? `https://github.com/acme/fixture/pull/${run.pr}` : null;
  const { lastInsertRowid } = db.run(
    `INSERT INTO runs (origin, automation_id, repo, status, pr_number, pr_url, started_at, finished_at)
     VALUES ('scheduled', ?, 'fixture', 'succeeded', ?, ?, ?, ?)`,
    [run.automation, run.pr ?? null, url, run.startedAt, run.startedAt + 1_000],
  );
  if (run.agentMs !== undefined) {
    db.run(
      `INSERT INTO run_agent_usage (run_id, step, harness, started_at, duration_ms)
       VALUES (?, 'implement', 'codex', ?, ?)`,
      [Number(lastInsertRowid), run.startedAt, run.agentMs],
    );
  }
}

/** Register a PR the way the worker does once it knows its state. */
function seedPr(db: Database, number: number, state: "open" | "merged"): void {
  const now = Date.now();
  db.run(
    `INSERT INTO agent_prs (provider, instance_url, project_path, change_number, web_url, repo,
       pr_number, state, close_reason, merged_at, created_at, updated_at)
     VALUES ('github', 'https://github.com', 'acme/fixture', ?1, ?2, 'acme/fixture', ?1, ?3, ?4, ?5, ?6, ?6)`,
    [
      number,
      `https://github.com/acme/fixture/pull/${number}`,
      state === "open" ? "open" : "closed",
      state === "open" ? null : "merged",
      state === "open" ? null : now,
      now,
    ],
  );
}

test.skipIf(!builtCli)(
  "an added automation shows what it delivered, and a quiet one can be paused",
  async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-automation-results-",
      dashboard: { port, tailscaleAutodetect: false },
      // Midnight on January 1st: scheduled, but never due during the test.
      automations: [
        { id: QUIET, cron: "0 0 1 1 *", prompt: "Audit the fixture.", repo: "fixture" },
      ],
    });
    const get = async <T>(path: string): Promise<T> => {
      const response = await fetch(`${baseUrl}${path}`);
      expect(response.status, worker.tail()).toBe(200);
      return (await response.json()) as T;
    };
    const post = async (path: string) => {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: dashboardWriteHeaders(baseUrl),
        body: "{}",
      });
      return { status: response.status, body: (await response.json()) as unknown };
    };
    const advise = async (...args: string[]): Promise<AdvisorBody> => {
      const result = await worker.runCli(["worker", "advise", ...args, "--json"]);
      expect(result.exitCode, result.stderr).toBe(0);
      return singleJson<AdvisorBody>(result);
    };
    const withDb = (write: (db: Database) => void): void => {
      const db = new Database(worker.dbPath);
      try {
        db.run("PRAGMA busy_timeout = 5000");
        write(db);
      } finally {
        db.close();
      }
    };
    try {
      await worker.prepare();
      const added = await worker.runCli(["automations", "add", PACK, "--repo", "fixture"]);
      expect(added.exitCode, added.stderr).toBe(0);
      worker.start();
      await worker.waitForReady();
      await waitForDashboardHealth(baseUrl, { describe: () => worker.tail() });
      expect((await advise()).results).toEqual([]);

      withDb((db) => {
        // Before the install: an earlier automation with the same id.
        seedRun(db, { automation: PACK, startedAt: Date.now() - 100 * 24 * HOUR, pr: 1 });
        seedPr(db, 1, "merged");
        for (const [pr, state] of [
          [2, "merged"],
          [3, "merged"],
          [4, "open"],
        ] as const) {
          seedRun(db, { automation: PACK, startedAt: Date.now(), pr });
          seedPr(db, pr, state);
        }
      });
      const { results } = await get<AdvisorBody>("/api/advisor");
      expect(results).toMatchObject([
        {
          key: KEY,
          status: "open",
          automationId: PACK,
          title: "Docs drift on fixture",
          detail: "2 PRs merged, 1 open",
          runs: 3,
          prs: 3,
          mergedPrs: 2,
          openPrs: 1,
        },
      ]);
      expect((await advise()).results).toEqual(results);
      // The same period on the Statistics page; its longest window has the old run too.
      const rowOf = async (window: string) =>
        (await cliStats(worker, window)).stats?.automations?.find(({ id }) => id === PACK);
      expect(await rowOf("90d")).toMatchObject({ runs: 3, prs: 3, mergedPrs: 2, tasks: 0 });
      expect(await rowOf("all")).toMatchObject({ runs: 4, prs: 4, mergedPrs: 3 });
      expect((await worker.runCli(["worker", "advise"])).stdout).toContain(
        "Docs drift on fixture: 2 PRs merged, 1 open, since ",
      );

      expect(await post(`/api/advisor/findings/${encodeURIComponent(KEY)}/dismiss`)).toMatchObject({
        status: 200,
        body: { result: { key: KEY, status: "dismissed" } },
      });
      expect((await advise()).results).toEqual([]);
      expect((await advise("--all")).results).toMatchObject([{ key: KEY, status: "dismissed" }]);

      withDb((db) => {
        for (let i = 0; i < 8; i++) {
          const startedAt = Date.now() - (i + 1) * HOUR;
          seedRun(db, { automation: QUIET, startedAt, agentMs: HOUR / 2 });
        }
      });
      const found = await get<AdvisorBody>("/api/advisor");
      expect(found.findings.map(({ key }) => key)).toContain(FINDING);

      const configPath = join(worker.workspaceDir, "workspace.toml");
      const before = readFileSync(configPath, "utf8").split("\n");
      expect(await post(`/api/automations/${QUIET}/pause`), worker.tail()).toMatchObject({
        status: 200,
        body: { automationId: QUIET, reload: "applied" },
      });
      const after = readFileSync(configPath, "utf8").split("\n");
      expect(after).toHaveLength(before.length);
      const changed = after.flatMap((line, index) =>
        line === before[index] ? [] : [[before[index], line]],
      );
      expect(changed).toEqual([["enabled = true", "enabled = false"]]);
      // Listed by the scheduler of the worker that was running all along.
      const { automations } = await get<{ automations: { id: string; enabled: boolean }[] }>(
        "/api/automations",
      );
      expect(automations.map(({ id, enabled }) => [id, enabled])).toEqual([
        [QUIET, false],
        [PACK, true],
      ]);
      expect((await advise()).findings.map(({ key }) => key)).not.toContain(FINDING);
      expect((await post(`/api/automations/${QUIET}/pause`)).status).toBe(409);
      expect((await post("/api/automations/nope/pause")).status).toBe(404);
    } finally {
      await worker.dispose();
    }
  },
  180_000,
);
