import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { AdvisorData } from "../src/lib/advisor/data";
import { listNotifications } from "../src/lib/notifications/store";
import {
  DashboardData,
  handleAutomations,
  handleRetryRun,
} from "../src/lib/observability/dashboard-api";
import type { DashboardAutomationView } from "../src/lib/observability/dashboard-api";
import { handleTryAutomation } from "../src/lib/observability/dashboard-automation-trial";
import { requiredDashboardLevel } from "../src/lib/observability/dashboard-access";
import type { TrialRequest } from "../src/lib/automation/trial";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunMeta } from "../src/lib/state/run-recorder";

const NIGHTLY = { origin: "manual", automationId: "nightly", repo: "web" } as const;

let dir: string;
let dbPath: string;
let runs: RunStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trial-exclusions-"));
  dbPath = join(dir, "queue.db");
  runs = new RunStore(dbPath);
});

afterEach(() => {
  runs.close();
  rmSync(dir, { recursive: true, force: true });
});

function finished(
  meta: RunMeta,
  status: "succeeded" | "failed" | "escalated" = "succeeded",
): number {
  const id = runs.createRun(meta);
  runs.finishRun(id, status, status !== "succeeded" ? "boom" : undefined);
  return id;
}

function read<T>(query: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

describe("a trial's run record", () => {
  test("keeps its marker and can be filtered", () => {
    const trial = finished({ ...NIGHTLY, trial: true });
    const real = finished(NIGHTLY);
    expect(runs.getRun(trial)?.trial).toBe(true);
    expect(runs.getRun(real)).not.toHaveProperty("trial");
    expect(runs.listRuns({ automationId: "nightly" }).map((run) => run.id)).toEqual([real, trial]);
    expect(runs.listRuns({ trial: true }).map((run) => run.id)).toEqual([trial]);
    expect(runs.listRuns({ trial: false }).map((run) => run.id)).toEqual([real]);
  });

  test("stays out of delivery and automation statistics and the advisor", () => {
    const real = finished(NIGHTLY);
    finished({ ...NIGHTLY, trial: true });
    finished({ ...NIGHTLY, trial: true }, "failed");
    expect(runs.getStats(null, "UTC").totals.runs).toBe(1);
    expect(runs.listShippedRunCandidates(0).automationRuns).toHaveLength(1);
    expect(runs.automationWork(0).runs.map((run) => run.id)).toEqual([real]);
    const seen = read((db) => new AdvisorData(db, Date.now() + 1000, []).runs());
    expect(seen.map((run) => run.id)).toEqual([real]);
  });

  test("its agent usage still counts", () => {
    const trial = finished({ ...NIGHTLY, trial: true });
    const call = runs.agentUsage.start(
      { runId: trial, step: "implement", harness: "claude-code" },
      Date.now(),
    );
    runs.agentUsage.finish(call!, {
      durationMs: 1000,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    expect(runs.agentUsageBreakdown({ since: 0 })).toMatchObject({ calls: 1, callsWithTokens: 1 });
  });

  test("a blocked trial sends no notification, a blocked run does", () => {
    const count = () =>
      read((db) => {
        const table = db
          .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notifications'")
          .get();
        return table ? listNotifications(db, { limit: 50 }).notifications.length : 0;
      });
    finished({ ...NIGHTLY, trial: true }, "escalated");
    expect(count()).toBe(0);
    finished({ ...NIGHTLY, origin: "scheduled" }, "escalated");
    expect(count()).toBeGreaterThan(0);
  });

  test("a database from before trials gains the column and keeps its runs", () => {
    const old = finished(NIGHTLY);
    runs.close();
    const db = new Database(dbPath);
    db.run("ALTER TABLE runs DROP COLUMN trial");
    db.close();
    // Read-only, nothing migrates: every run counts.
    const seen = read((reader) => new AdvisorData(reader, Date.now() + 1000, []).runs());
    expect(seen.map((run) => run.id)).toEqual([old]);
    runs = new RunStore(dbPath);
    expect(runs.getRun(old)).not.toHaveProperty("trial");
    expect(runs.getStats(null, "UTC").totals.runs).toBe(1);
  });
});

describe("dashboard", () => {
  let data: DashboardData;
  let tried: TrialRequest[];
  let triggered: string[];

  function open(withTrials = true): DashboardData {
    tried = [];
    triggered = [];
    data = new DashboardData({
      dbPath,
      workingDir: dir,
      automationActions: {
        list: () => [{ id: "nightly", enabled: true, prompt: "p", interval: "1d" }],
        trigger: async (id) => {
          triggered.push(id);
          return { ok: true };
        },
        ...(withTrials
          ? {
              tryOut: async (request) => {
                tried.push(request);
                return request.id === "busy"
                  ? { ok: false, reason: "already running" }
                  : { ok: true };
              },
            }
          : {}),
      },
    });
    return data;
  }

  afterEach(() => data?.close());

  test("starts a trial with act access", async () => {
    expect(requiredDashboardLevel("POST", "/api/automations/nightly/trial")).toBe("act");
    open();
    expect(await handleTryAutomation(data, "nightly", undefined)).toMatchObject({
      status: 202,
      body: { automationId: "nightly", trial: true },
    });
    expect((await handleTryAutomation(data, "flaky", { repo: "web" })).status).toBe(202);
    expect(tried).toEqual([{ id: "nightly" }, { id: "flaky", repo: "web" }]);
  });

  test("refuses a bad body, a refusal, a run in progress, and a missing worker", async () => {
    open();
    expect((await handleTryAutomation(data, "nightly", { repo: 3 })).status).toBe(400);
    expect((await handleTryAutomation(data, "%", undefined)).status).toBe(400);
    expect((await handleTryAutomation(data, "busy", undefined)).status).toBe(409);
    runs.createRun(NIGHTLY);
    expect((await handleTryAutomation(data, "nightly", undefined)).status).toBe(409);
    data.close();
    open(false);
    expect((await handleTryAutomation(data, "flaky", undefined)).status).toBe(409);
  });

  test("a trial is not the automation's last run", () => {
    const real = finished(NIGHTLY);
    finished({ ...NIGHTLY, trial: true });
    const body = handleAutomations(open()).body as { automations: DashboardAutomationView[] };
    expect(body.automations[0]?.lastRun?.id).toBe(real);
  });

  test("a retry of a trial is a trial, also for a pack that is not installed", async () => {
    const trial = finished(
      { ...NIGHTLY, automationId: "dependency-security", trial: true },
      "failed",
    );
    open();
    const deps = { resolveActor: async () => ({ email: "dev@example.com" }) };
    const response = await handleRetryRun(data, String(trial), deps as never);
    expect(response.status).toBe(202);
    expect(tried).toEqual([{ id: "dependency-security", repo: "web" }]);
    expect(triggered).toEqual([]);
  });
});
