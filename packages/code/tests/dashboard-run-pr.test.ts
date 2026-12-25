import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { DashboardData, handleRunDetail } from "../src/lib/observability/dashboard-api";
import type { RunPrView } from "../src/lib/observability/dashboard-run-pr";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunOrigin, RunStatus } from "../src/lib/state/run-recorder";
import { WorkerState } from "../src/lib/state/worker-state";

const REPO = "acme/web";
const PR_URL = `https://github.com/${REPO}/pull/7`;
const LEFT_FOR_PERSON = "auto-merge left this PR for a person to review and merge on the code host";

interface DetailBody {
  run: { id: number };
  stages: unknown[];
  retry: { eligible: boolean; reason?: string };
  pr?: RunPrView;
}

describe("run detail pull request", () => {
  let dir: string;
  let dbPath: string;
  let runs: RunStore;
  let state: WorkerState;
  let data: DashboardData;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dashboard-run-pr-"));
    mkdirSync(join(dir, "state"));
    dbPath = join(dir, "state", "queue.db");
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

  function followUp(origin: RunOrigin = "auto_merge", status: RunStatus = "escalated"): number {
    const id = runs.createRun({ origin, repo: REPO, prNumber: 7, prUrl: PR_URL });
    runs.finishRun(id, status as "escalated", "too many changed lines");
    return id;
  }

  /** The task run that opened the PR, whose description names it. */
  function registerPr(): number {
    const id = runs.createRun({ origin: "task", taskKey: "DEV-7", prUrl: PR_URL });
    runs.setRunTicket(id, { description: "# Fix the login\n\nDetails" });
    runs.finishRun(id, "succeeded");
    state.recordAgentPr({ repo: REPO, prNumber: 7, taskKey: "DEV-7" });
    return id;
  }

  function detail(id: number): DetailBody {
    const response = handleRunDetail(data, String(id));
    expect(response.status).toBe(200);
    return response.body as DetailBody;
  }

  test("an open PR has its identity, title and diff, and auto-merge names the next step", () => {
    registerPr();
    const body = detail(followUp());
    expect(body.pr).toEqual({
      provider: "github",
      instanceUrl: "https://github.com",
      repo: REPO,
      prNumber: 7,
      state: "open",
      title: "Fix the login",
      diffAvailable: true,
    });
    expect(body.retry).toMatchObject({ eligible: false, reason: LEFT_FOR_PERSON });
  });

  test("a merged PR has its merge time and no longer asks for a person", () => {
    registerPr();
    const id = followUp();
    const mergedAt = Date.now() - 60_000;
    state.markAgentPrClosed(REPO, 7, "merged", { mergedAt });
    const body = detail(id);
    expect(body.pr).toMatchObject({ state: "merged", mergedAt, diffAvailable: true });
    expect(body.retry.reason).toBe("auto-merge decisions cannot be re-run from the dashboard");
  });

  test("a PR closed without merging, or for an unknown reason, is closed without a diff", () => {
    registerPr();
    const id = followUp();
    for (const reason of [undefined, "closed"] as const) {
      state.recordAgentPr({ repo: REPO, prNumber: 7, taskKey: "DEV-7" });
      state.markAgentPrClosed(REPO, 7, reason);
      const { pr } = detail(id);
      expect(pr).toMatchObject({ state: "closed", diffAvailable: false });
      expect(pr).not.toHaveProperty("mergedAt");
    }
  });

  test("a merge without a recorded time is merged, without a diff the route would refuse", () => {
    registerPr();
    const id = followUp();
    state.markAgentPrClosed(REPO, 7, "merged");
    const db = new Database(dbPath);
    db.run("UPDATE agent_prs SET merged_at = NULL, host_merged_at = NULL");
    db.close();
    const { pr } = detail(id);
    expect(pr).toMatchObject({ state: "merged", diffAvailable: false });
    expect(pr).not.toHaveProperty("mergedAt");
  });

  test("only an escalated auto-merge run gets the open-PR sentence", () => {
    registerPr();
    expect(detail(followUp("ci_fix")).retry.reason).toContain("CI fixes start from");
    expect(detail(followUp("auto_merge", "failed")).retry.reason).toContain("cannot be re-run");
  });

  test("the task run that opened the PR has it too and keeps its retry info", () => {
    const body = detail(registerPr());
    expect(body.pr).toMatchObject({ state: "open", diffAvailable: true });
    expect(body.retry.reason).toBe("this run already succeeded");
  });

  test("a PR without a described run has no title", () => {
    state.recordAgentPr({ repo: REPO, prNumber: 7 });
    expect(detail(followUp()).pr).not.toHaveProperty("title");
  });

  test("no registry row, no PR URL, and no agent_prs table leave pr out", () => {
    const id = followUp();
    expect(detail(id)).not.toHaveProperty("pr");
    const task = runs.createRun({ origin: "task", taskKey: "DEV-8" });
    expect(detail(task)).not.toHaveProperty("pr");

    const db = new Database(dbPath);
    db.run("DROP TABLE agent_prs");
    db.close();
    const body = detail(id);
    expect(body).not.toHaveProperty("pr");
    expect(body.run.id).toBe(id);
    expect(body.retry.reason).toBe("auto-merge decisions cannot be re-run from the dashboard");
  });
});
