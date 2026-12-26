import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { DashboardData, handleRuns } from "../src/lib/observability/dashboard-api";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunMeta } from "../src/lib/state/run-recorder";

describe("GET /api/runs search", () => {
  let dir: string;
  let store: RunStore;
  let data: DashboardData;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "run-search-"));
    const dbPath = join(dir, "queue.db");
    store = new RunStore(dbPath);
    data = new DashboardData({ dbPath, workingDir: dir });
  });

  afterEach(() => {
    data.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seed(meta: Partial<RunMeta>, description?: string): number {
    const id = store.createRun({ origin: "task", ...meta });
    if (description) store.setRunTicket(id, { description });
    return id;
  }

  function search(term: string, other: Record<string, string> = {}) {
    const response = handleRuns(data, new URLSearchParams({ search: term, ...other }));
    expect(response.status).toBe(200);
    const body = response.body as { runs: { id: number; taskTitle?: string }[]; total: number };
    return { ids: body.runs.map((run) => run.id), total: body.total, runs: body.runs };
  }

  test("matches each field by case-insensitive substring", () => {
    const byField = {
      "roj-22": seed({ taskKey: "PROJ-228" }),
      "ops-9": seed({ taskKey: "local-x", ticketKey: "OPS-91" }),
      "ACME/inf": seed({ taskKey: "A-1", repo: "acme/infra" }),
      NIGHTLY: seed({ origin: "scheduled", automationId: "nightly-tidy" }),
      "Feature/Sso": seed({ taskKey: "A-2", branch: "feature/sso-login" }),
      "PROVIDER versions": seed({ taskKey: "A-3" }, "# Pin provider versions\n\nBody"),
    };
    for (const [term, id] of Object.entries(byField)) {
      expect([term, search(term).ids]).toEqual([term, [id]]);
    }
    expect(search("nothing-like-this")).toMatchObject({ ids: [], total: 0 });
  });

  test("a title matches as the row shows it; the rest of the description does not", () => {
    const id = seed(
      { taskKey: "A-1" },
      "---\nkey: local-a\ntitle: Raise `DASHBOARD_PORT` für Büros\n---\n\nMentions DEV-228.",
    );
    expect(search("dashboard_port").ids).toEqual([id]);
    expect(search("BÜROS").runs[0]?.taskTitle).toBe("Raise DASHBOARDPORT für Büros");
    expect(search("DEV-228").total).toBe(0);
    expect(search("local-a").total).toBe(0);
  });

  test("a PR number matches exactly, with or without #", () => {
    const pr = seed({ origin: "pr_mention", repo: "acme/web", prNumber: 1222 });
    seed({ origin: "pr_mention", repo: "acme/web", prNumber: 12_220 });
    const key = seed({ taskKey: "DEV-1222" });

    expect(search("#1222").ids).toEqual([pr]);
    expect(search(" 1222 ").ids).toEqual([key, pr]);
    expect(search("#122").ids).toEqual([]);
    expect(search("9".repeat(50)).ids).toEqual([]);
  });

  test("% _ and \\ are literal", () => {
    const percent = seed({ taskKey: "A-1" }, "Cut costs by 50% now");
    const underscore = seed({ taskKey: "A-2", branch: "fix/a_b" });
    seed({ taskKey: "A-3", branch: "fix/axb" });
    const backslash = seed({ taskKey: "A-4", branch: "fix\\c" });

    expect(search("%").ids).toEqual([percent]);
    expect(search("_").ids).toEqual([underscore]);
    expect(search("a_b").ids).toEqual([underscore]);
    expect(search("\\").ids).toEqual([backslash]);
  });

  test("combines with filters and pages with the right total", () => {
    const failed: number[] = [];
    for (let i = 0; i < 6; i++) {
      const id = seed({ taskKey: `A-${i}` }, i % 2 ? "# Rotate keys" : "# Something else");
      store.finishRun(id, i < 4 ? "failed" : "succeeded");
      if (i < 4 && i % 2) failed.unshift(id);
    }
    seed({ taskKey: "B-1", repo: "acme/rotate" });

    expect(search("rotate").total).toBe(4);
    expect(search("rotate", { status: "failed" })).toMatchObject({ ids: failed, total: 2 });
    expect(search("rotate", { status: "failed", limit: "1", offset: "1" })).toMatchObject({
      ids: [failed[1]],
      total: 2,
    });
  });

  test("a blank term is no filter and an over-long one is a 400", () => {
    seed({ taskKey: "A-1" });
    expect(search("  ").total).toBe(1);
    expect(search("x".repeat(200)).total).toBe(0);
    const response = handleRuns(data, new URLSearchParams({ search: "x".repeat(201) }));
    expect(response).toEqual({
      status: 400,
      body: { error: "search must be at most 200 characters" },
    });
  });
});
