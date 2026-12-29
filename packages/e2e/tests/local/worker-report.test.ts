/**
 * `devintern worker report` through the built CLI, on a seeded workspace
 * database with no worker running and a loopback stand-in for GitHub's GraphQL
 * API.
 *
 * Production code: `packages/code/src/lib/worker/report-command.ts`.
 */

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InjectedTaskStore } from "../../../code/src/lib/state/injected-tasks";
import { RunStore } from "../../../code/src/lib/state/run-recorder";
import type { RunMeta } from "../../../code/src/lib/state/run-recorder";
import { WorkerState } from "../../../code/src/lib/state/worker-state";
import { githubFakeEnvironment } from "../../helpers/github-fake-env";
import { cliPath, WorkerFixture } from "../../helpers/worker";
import { singleJson } from "../../helpers/worker-cli-state";

const TOKEN = "ghp_e2ereport";
const SECRET = "E2ESECRETSUBJECT";
const TITLES: Record<number, { title: string; body: string }> = {
  1: { title: "[WEB-1] Show the total", body: "Task WEB-1: Show the total" },
  2: {
    title: "[SEC-2] Confidential change",
    body: "Task SEC-2 is confidential, so its title, description, and implementation summary are not included here. See the ticket for details.",
  },
  3: { title: "Waiting change", body: "" },
  4: { title: "[WEB-4] Faster search", body: "" },
  5: { title: "[acme-errors-web-1a] Handle an empty cart", body: "" },
  6: { title: "[2026-02-03t04-30-28-024z] Repair a flaky test", body: "" },
  7: { title: "[local-bump-packages] Bump packages", body: "" },
  8: { title: "[local-export-orders] Export orders", body: "" },
};

/** The runs that opened the PRs; an automation queued 7 by itself, and a person chose 8. */
function seedRuns(dbPath: string): void {
  const runs = new RunStore(dbPath);
  const opened = (number: number, meta: RunMeta) => {
    const id = runs.createRun({ repo: "web", ...meta });
    runs.setRunPr(id, {
      prNumber: number,
      url: `https://github.com/acme/storefront/pull/${number}`,
    });
    runs.finishRun(id, "succeeded");
    return id;
  };
  runs.setRunTicket(opened(2, { origin: "task", taskKey: "SEC-2" }), { description: SECRET });
  opened(4, { origin: "task", taskKey: "WEB-4" });
  opened(5, { origin: "error_monitor", taskKey: "acme-errors-web-1a" });
  const parentRunId = opened(6, {
    origin: "scheduled",
    taskKey: "2026-02-03t04-30-28-024z",
    automationId: "nightly-chores",
  });
  const tasks = new InjectedTaskStore(dbPath);
  for (const [number, taskKey, actor] of [
    [7, "local-bump-packages", "local:add"],
    [8, "local-export-orders", "dashboard:local"],
  ] as const) {
    tasks.enqueue({
      taskKey,
      repo: "web",
      title: taskKey,
      body: "",
      taskFile: "",
      actor,
      parentRunId,
    });
    opened(number, { origin: "local", taskKey });
  }
  tasks.close();
  runs.close();
}

function seed(worker: WorkerFixture): void {
  mkdirSync(join(worker.workspaceDir, "state"), { recursive: true });
  writeFileSync(
    join(worker.workspaceDir, "workspace.toml"),
    `[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/storefront.git"
[repos.env]
GITHUB_TOKEN = "${TOKEN}"

[[repos]]
name = "api"
remote = "https://github.com/acme/api.git"
`,
  );
  new WorkerState(worker.dbPath).close();
  const db = new Database(worker.dbPath);
  const add = (project: string, number: number, key: string | null, merged: string | null) =>
    db.run(
      `INSERT INTO agent_prs (provider, instance_url, project_path, change_number, web_url, repo,
         pr_number, task_key, state, close_reason, merged_at, created_at, updated_at)
       VALUES ('github', 'https://github.com', ?1, ?2, ?3, ?1, ?2, ?4, ?5, ?6, ?7, ?8, ?8)`,
      [
        project,
        number,
        `https://github.com/${project}/pull/${number}`,
        key,
        merged ? "closed" : "open",
        merged ? "merged" : null,
        merged ? Date.parse(merged) : null,
        Date.parse("2026-01-02T00:00:00Z"),
      ],
    );
  add("acme/storefront", 1, "WEB-1", "2026-01-31T22:30:00Z");
  add("acme/storefront", 2, "SEC-2", "2026-01-10T12:00:00Z");
  add("acme/storefront", 3, null, null);
  add("acme/storefront", 4, "WEB-4", "2026-02-02T12:00:00Z");
  add("acme/storefront", 5, "acme-errors-web-1a", "2026-02-03T12:00:00Z");
  add("acme/storefront", 6, "2026-02-03t04-30-28-024z", "2026-02-04T12:00:00Z");
  add("acme/storefront", 7, "local-bump-packages", "2026-02-05T12:00:00Z");
  add("acme/storefront", 8, "local-export-orders", "2026-02-06T12:00:00Z");
  add("acme/api", 9, "API-9", "2026-01-10T12:00:00Z");
  seedRuns(worker.dbPath);
  // One file, so an unchanged database is an unchanged file.
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

test.skipIf(!existsSync(cliPath))(
  "worker report prints one repository's delivery, and never writes the database",
  async () => {
    let refuse = false;
    const github = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        if (refuse || request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        const { query } = (await request.json()) as { query: string };
        const numbers = [...query.matchAll(/number: (\d+)/g)].map((match) => Number(match[1]));
        return Response.json({
          data: {
            repository: Object.fromEntries(numbers.map((n) => [`p${n}`, TITLES[n] ?? null])),
          },
        });
      },
    });
    const worker = new WorkerFixture({
      rootPrefix: "devintern-e2e-worker-report-",
      env: githubFakeEnvironment(`http://127.0.0.1:${github.port}`),
    });
    const report = (...args: string[]) => worker.runCli(["worker", "report", ...args]);
    const january = ["--repo", "web", "--month", "2026-01", "--tz", "Europe/Berlin"];
    try {
      seed(worker);
      const before = readFileSync(worker.dbPath);

      const online = await report(...january);
      expect(online).toEqual({
        exitCode: 0,
        stderr: "",
        stdout: `# web: delivered in January 2026

2 pull requests merged, for 1 ticket.

## Merged

| Date | Change | Ticket | Pull request |
| --- | --- | --- | --- |
| Jan 10 | Confidential change |  | [#2](https://github.com/acme/storefront/pull/2) |
| Jan 31 | Show the total | WEB-1 | [#1](https://github.com/acme/storefront/pull/1) |

Pull requests opened by DevIntern in acme/storefront, Jan 1 to Jan 31, 2026 (Europe/Berlin).
`,
      });

      // 22:30 UTC is already February in Tokyo.
      const tokyo = await report(
        "--repo",
        "web",
        "--month",
        "2026-01",
        "--tz",
        "Asia/Tokyo",
        "--json",
      );
      expect(singleJson(tokyo)).toMatchObject({
        schema: "devintern.worker-report",
        version: 1,
        counts: { merged: 1, waiting: null, closed: 0 },
        merged: [{ number: 2, ticket: null }],
      });

      const february = ["--repo", "web", "--month", "2026-02", "--tz", "UTC"];
      expect(await report(...february)).toEqual({
        exitCode: 0,
        stderr: "",
        stdout: `# web: delivered in February 2026

2 pull requests merged for requested work, for 1 ticket. 1 fixed an error found by monitoring. 2 were scheduled maintenance.

## Requested work

| Date | Change | Ticket | Pull request |
| --- | --- | --- | --- |
| Feb 2 | Faster search | WEB-4 | [#4](https://github.com/acme/storefront/pull/4) |
| Feb 6 | Export orders |  | [#8](https://github.com/acme/storefront/pull/8) |

## Error fixes

| Date | Change | Pull request |
| --- | --- | --- |
| Feb 3 | Handle an empty cart | [#5](https://github.com/acme/storefront/pull/5) |

## Scheduled maintenance

| Date | Change | Pull request |
| --- | --- | --- |
| Feb 4 | Repair a flaky test | [#6](https://github.com/acme/storefront/pull/6) |
| Feb 5 | Bump packages | [#7](https://github.com/acme/storefront/pull/7) |

Pull requests opened by DevIntern in acme/storefront, Feb 1 to Feb 28, 2026 (UTC).
`,
      });
      expect(singleJson(await report(...february, "--json"))).toMatchObject({
        version: 1,
        counts: {
          merged: 5,
          mergedByKind: { requested: 2, error_fix: 1, maintenance: 2 },
          tickets: 1,
        },
        merged: [
          { number: 4, kind: "requested", ticket: { key: "WEB-4" } },
          { number: 5, kind: "error_fix", ticket: null },
          { number: 6, kind: "maintenance", ticket: null },
          { number: 7, kind: "maintenance", ticket: null },
          { number: 8, kind: "requested", ticket: null },
        ],
      });

      const recent = await report("--repo", "web", "--since", "2026-01-01", "--json");
      expect(singleJson(recent)).toMatchObject({
        waiting: [{ number: 3, title: "Waiting change" }],
      });

      refuse = true;
      for (const extra of [[], ["--offline"]]) {
        const untitled = await report(...january, ...extra);
        expect(untitled.exitCode).toBe(0);
        expect(untitled.stdout).toContain("| Jan 31 | Pull request #1 |  | [#1](");
        expect(untitled.stderr).toContain("2 titles are missing: ");
        expect(untitled.stdout + untitled.stderr).not.toMatch(/SEC-2|WEB-1/);
        expect(untitled.stdout + untitled.stderr).not.toContain(SECRET);
      }

      const file = join(worker.root, "january.md");
      expect(await report(...january, "--offline", "--output", file)).toMatchObject({
        exitCode: 0,
        stdout: "",
      });
      expect((await report(...january, "--offline", "--output", file)).exitCode).toBe(1);

      const unknown = await report("--repo", "wbe", "--json");
      expect(unknown.exitCode).toBe(1);
      expect(singleJson(unknown)).toMatchObject({
        errorCode: "unknown_repo",
        nextSteps: [{ command: "devintern worker report --repo web --json" }, {}],
      });

      expect(readFileSync(worker.dbPath).equals(before)).toBe(true);

      const help = await worker.runCli(["worker", "--help"]);
      expect(help.stdout).toContain("  report              What was delivered in one repository");
    } finally {
      await github.stop(true);
      await worker.dispose();
    }
  },
  120_000,
);
