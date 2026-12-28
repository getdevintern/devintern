import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { DashboardData, handleAgentPrs } from "../src/lib/observability/dashboard-api";
import type { AgentPrView } from "../src/lib/observability/dashboard-agent-prs";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunMeta } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";
import { storedTicketTitle } from "../src/lib/task/confidential";

const REPO = "acme/web";
const url = (number: number, repo = REPO): string => `https://github.com/${repo}/pull/${number}`;

describe("agent PR titles", () => {
  let dir: string;
  let runs: RunStore;
  let state: WorkerState;
  let data: DashboardData;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-pr-titles-"));
    const dbPath = join(dir, "state", "queue.db");
    mkdirSync(join(dir, "state"));
    runs = new RunStore(dbPath);
    state = new WorkerState(dbPath);
    data = new DashboardData({ dbPath, workingDir: dir, workspaceDir: dir });
  });

  afterEach(() => {
    data.close();
    runs.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function addRun(meta: Partial<RunMeta>, description?: string, title?: string): number {
    const id = runs.createRun({ origin: "task", ...meta });
    runs.setRunTicket(id, { description, title });
    runs.finishRun(id, "succeeded");
    return id;
  }

  function list(query = ""): Map<string, AgentPrView> {
    const response = handleAgentPrs(data, new URLSearchParams(query));
    expect(response.status).toBe(200);
    return new Map((response.body as { prs: AgentPrView[] }).prs.map((pr) => [pr.prUrl, pr]));
  }

  function writeRepos(repos: Record<string, string>): void {
    const entries = Object.entries(repos).map(
      ([name, remote]) => `[[repos]]\nname = "${name}"\nremote = "${remote}"\n`,
    );
    writeFileSync(
      join(dir, "workspace.toml"),
      `[workspace]\n\n[defaults]\ntracker = "jira"\ntask_query = "status = Open"\n\n${entries.join("\n")}`,
    );
  }

  test("tracker, ad-hoc, and automation PRs get the title of their task", () => {
    addRun({ taskKey: "DEV-1", repo: "web", prUrl: url(1) }, "# Fix the login\n\nDetails");
    state.recordAgentPr({ repo: REPO, prNumber: 1, taskKey: "DEV-1" });
    addRun(
      { origin: "local", taskKey: "local-b", repo: "web", prUrl: url(2) },
      '---\nkey: local-b\ntitle: "Add retries"\n---\n# Ignored heading\n',
    );
    state.recordAgentPr({ repo: REPO, prNumber: 2, taskKey: "local-b" });
    // Registered without a task key: only the PR URL leads to the run.
    addRun(
      { origin: "scheduled", automationId: "deps", taskKey: "auto-deps-1", prUrl: url(3) },
      "Update the dependencies\n\nOpen one PR.",
    );
    state.recordAgentPr({ repo: REPO, prNumber: 3 });

    const prs = list();
    expect(prs.get(url(1))?.title).toBe("Fix the login");
    expect(prs.get(url(2))?.title).toBe("Add retries");
    expect(prs.get(url(3))?.title).toBe("Update the dependencies");
  });

  test("a stored ticket title wins over the description, or stands in for a missing one", () => {
    addRun(
      { taskKey: "DEV-1", prUrl: url(1) },
      "## User Story\n\nAs a user, I want exports.",
      " Export runs as `CSV_V2` ",
    );
    addRun({ taskKey: "DEV-2", prUrl: url(2) }, undefined, "Overview");
    for (const number of [1, 2]) {
      state.recordAgentPr({ repo: REPO, prNumber: number, taskKey: `DEV-${number}` });
    }
    const prs = list();
    expect(prs.get(url(1))?.title).toBe("Export runs as `CSV_V2`");
    expect(prs.get(url(2))?.title).toBe("Overview");
  });

  test("a confidential ticket shows the neutral title, never its own or its description", () => {
    const title = storedTicketTitle({ summary: "Rotate the key", labels: ["confidential"] }, false);
    addRun({ taskKey: "DEV-1", repo: REPO, prUrl: url(1) }, "Leaked key in the logs", title);
    // Marked only after its first run opened the PR.
    addRun({ taskKey: "DEV-2", repo: REPO, prUrl: url(2) }, "Body", "Rotate the token");
    addRun({ taskKey: "DEV-2", repo: REPO }, "Body", title);
    // An older ad-hoc run, whose title is only in its description.
    addRun({ taskKey: "local-task", prUrl: url(3) }, "---\ntitle: '[Security] Leak'\n---\n");
    state.recordAgentPr({ repo: REPO, prNumber: 1, taskKey: "DEV-1" });
    state.recordAgentPr({ repo: REPO, prNumber: 2, taskKey: "DEV-2" });
    state.recordAgentPr({ repo: REPO, prNumber: 3, taskKey: "local-task" });

    const prs = [...list().values()];
    expect(prs.map((pr) => pr.title)).toEqual(Array(3).fill("Confidential change"));
  });

  test("a database without the title column still derives titles", () => {
    addRun({ taskKey: "DEV-1", prUrl: url(1) }, "# Fix the login");
    state.recordAgentPr({ repo: REPO, prNumber: 1, taskKey: "DEV-1" });
    const db = new Database(join(dir, "state", "queue.db"));
    db.run("ALTER TABLE runs DROP COLUMN task_title");
    db.close();
    expect(list().get(url(1))?.title).toBe("Fix the login");
  });

  test("a later auto-merge run without a description keeps the title, open and merged", () => {
    for (const number of [1, 2]) {
      addRun({ taskKey: `DEV-${number}`, prUrl: url(number) }, `# Task ${number}`);
      state.recordAgentPr({ repo: REPO, prNumber: number, taskKey: `DEV-${number}` });
      addRun({ origin: "auto_merge", repo: REPO, prNumber: number, prUrl: url(number) });
    }
    state.markAgentPrClosed(REPO, 2, "merged");

    expect(list().get(url(1))).toMatchObject({
      title: "Task 1",
      latestRun: { origin: "auto_merge" },
    });
    expect(list("state=merged").get(url(2))).toMatchObject({
      title: "Task 2",
      latestRun: { origin: "auto_merge" },
    });
  });

  test("no title field without a matching run, or when nothing names the task", () => {
    state.recordAgentPr({ repo: REPO, prNumber: 1, taskKey: "DEV-1" });
    addRun({ taskKey: "DEV-2", prUrl: url(2) }, "---\nkey: DEV-2\n---\n");
    state.recordAgentPr({ repo: REPO, prNumber: 2, taskKey: "DEV-2" });
    addRun({ taskKey: "DEV-3", prUrl: url(3) }, "## Problem\n\nThe export is slow.");
    state.recordAgentPr({ repo: REPO, prNumber: 3, taskKey: "DEV-3" });

    const prs = [...list().values()];
    expect(prs).toHaveLength(3);
    for (const pr of prs) expect(pr).not.toHaveProperty("title");
  });

  test("a run on the PR's URL wins over a newer one that shares only the key", () => {
    addRun({ taskKey: "DEV-1", repo: REPO, prUrl: url(1) }, "# From this PR");
    addRun({ taskKey: "DEV-1", repo: REPO }, "# From the key");
    state.recordAgentPr({ repo: REPO, prNumber: 1, taskKey: "DEV-1" });
    expect(list().get(url(1))?.title).toBe("From this PR");
  });

  test("two repositories sharing a task key keep their own titles", () => {
    writeRepos({
      web: "git@github.com:acme/web.git",
      api: "https://github.com/acme/api.git",
    });
    // Only the key matches: no run recorded these PR URLs.
    addRun({ taskKey: "DEV-1", repo: "web" }, "# Web title");
    addRun({ taskKey: "DEV-1", repo: "api" }, "# Api title");
    for (const repo of [REPO, "acme/api", "other/web"]) {
      state.recordAgentPr({ repo, prNumber: 1, taskKey: "DEV-1" });
    }

    const prs = list();
    expect(prs.get(url(1))?.title).toBe("Web title");
    expect(prs.get(url(1, "acme/api"))?.title).toBe("Api title");
    // Same last path segment as a registered name, but another project.
    expect(prs.get(url(1, "other/web"))).not.toHaveProperty("title");
  });

  test("a key match from another repository or an unknown one gives no title", () => {
    addRun({ taskKey: "DEV-1", repo: "web", prUrl: url(9, "acme/api") }, "# Other PR's repo");
    addRun({ taskKey: "DEV-1", repo: "acme/api" }, "# Other path");
    addRun({ taskKey: "DEV-1", repo: "web" }, "# Unregistered name");
    addRun({ taskKey: "DEV-1" }, "# No repo");
    state.recordAgentPr({ repo: REPO, prNumber: 1, taskKey: "DEV-1" });
    expect(list().get(url(1))).not.toHaveProperty("title");

    addRun({ taskKey: "DEV-1", repo: "Acme/Web" }, "# Same path");
    expect(list().get(url(1))?.title).toBe("Same path");
  });

  test("a replacement PR of the same task and repository gets the title", () => {
    addRun({ taskKey: "DEV-1", repo: "web", prUrl: url(1) }, "# Fix the login");
    state.recordAgentPr({ repo: REPO, prNumber: 2, taskKey: "DEV-1" });
    expect(list().get(url(2))?.title).toBe("Fix the login");
  });
});
