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
};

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
  add("acme/api", 9, "API-9", "2026-01-10T12:00:00Z");
  db.run(
    `CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, task_key TEXT, description TEXT)`,
  );
  db.run(`INSERT INTO runs (task_key, description) VALUES ('SEC-2', ?)`, [SECRET]);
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
