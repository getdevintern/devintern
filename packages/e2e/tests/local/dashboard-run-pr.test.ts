/**
 * The pull request part of `GET /api/runs/:id` through the built CLI: a
 * follow-up run reports what became of its PR and what is left for a person.
 *
 * A real worker run supplies the described task and the database; the PR
 * registry row and the auto-merge run are written directly, because no code
 * host is involved in this read.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { DashboardFixture } from "../../helpers/dashboard";
import { cliPath, WorkerFixture } from "../../helpers/worker";

const builtCli = existsSync(cliPath);
const PR_URL = "https://github.com/acme/web/pull/7";

interface RunDetail {
  run: { id: number; status: string; outcomeReason?: string };
  retry: { eligible: boolean; reason?: string };
  pr?: Record<string, unknown>;
}

function withDb<T>(path: string, body: (db: Database) => T): T {
  const db = new Database(path);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return body(db);
  } finally {
    db.close();
  }
}

test.skipIf(!builtCli)(
  "a run's detail reports its PR as open, merged, closed, or unregistered",
  async () => {
    const worker = new WorkerFixture();
    let dashboard: DashboardFixture | undefined;
    try {
      await worker.prepare();
      const task = await worker.addTask({
        title: "Greet the world",
        body: "Change the greeting to Hello, world! and run bun test.",
      });
      worker.start();
      const settled = await worker.waitForSettled(task.id);
      expect(settled.task.status, worker.tail()).toBe("done");
      const taskRunId = settled.runs.at(-1)!.id;
      await worker.stop();

      const followUpId = withDb(worker.dbPath, (db) => {
        db.run("UPDATE runs SET pr_url = ?, pr_number = 7 WHERE id = ?", [PR_URL, taskRunId]);
        const now = Date.now();
        const { lastInsertRowid } = db.run(
          `INSERT INTO runs (origin, repo, pr_number, pr_url, status, outcome_reason, started_at, finished_at)
           VALUES ('auto_merge', 'acme/web', 7, ?, 'escalated', 'too many changed lines', ?, ?)`,
          [PR_URL, now, now],
        );
        return Number(lastInsertRowid);
      });

      dashboard = await DashboardFixture.start(worker);
      const { baseUrl } = dashboard;
      const detail = async (id: number): Promise<RunDetail> => {
        const response = await fetch(`${baseUrl}/api/runs/${id}`);
        expect(response.status).toBe(200);
        return (await response.json()) as RunDetail;
      };

      const unregistered = await detail(followUpId);
      expect(unregistered).not.toHaveProperty("pr");
      expect(unregistered.retry).toMatchObject({
        eligible: false,
        reason: "auto-merge decisions cannot be re-run from the dashboard",
      });

      withDb(worker.dbPath, (db) =>
        db.run(
          `INSERT INTO agent_prs (provider, instance_url, project_path, change_number, web_url,
             repo, pr_number, state, created_at, updated_at)
           VALUES ('github', 'https://github.com', 'acme/web', 7, ?, 'acme/web', 7, 'open', 1, 1)`,
          [PR_URL],
        ),
      );
      const open = await detail(followUpId);
      expect(open.run).toMatchObject({
        status: "escalated",
        outcomeReason: "too many changed lines",
      });
      expect(open.pr).toEqual({
        provider: "github",
        instanceUrl: "https://github.com",
        repo: "acme/web",
        prNumber: 7,
        state: "open",
        title: "Greet the world",
        diffAvailable: true,
      });
      expect(open.retry.reason).toBe(
        "auto-merge left this PR for a person to review and merge on the code host",
      );
      expect((await detail(taskRunId)).pr).toEqual(open.pr);

      const mergedAt = Date.now() - 60_000;
      withDb(worker.dbPath, (db) =>
        db.run("UPDATE agent_prs SET state = 'closed', close_reason = 'merged', merged_at = ?", [
          mergedAt,
        ]),
      );
      const merged = await detail(followUpId);
      expect(merged.pr).toEqual({ ...open.pr, state: "merged", mergedAt });
      expect(merged.retry.reason).toBe(unregistered.retry.reason!);

      withDb(worker.dbPath, (db) =>
        db.run("UPDATE agent_prs SET close_reason = 'closed', merged_at = NULL"),
      );
      expect((await detail(followUpId)).pr).toEqual({
        ...open.pr,
        state: "closed",
        diffAvailable: false,
      });
    } finally {
      await dashboard?.stop();
      await worker.dispose();
    }
  },
  180_000,
);
