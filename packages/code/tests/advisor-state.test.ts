import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";

import type { AdvisorCheck } from "../src/lib/advisor/check";
import { readAdvisor, setFindingStatus, storeEvaluation } from "../src/lib/advisor/evaluate";
import type { AdvisorTarget } from "../src/lib/advisor/evaluate";
import { mergeFindings } from "../src/lib/advisor/finding-state";
import type { StoredFinding } from "../src/lib/advisor/finding-state";
import { readStoredFindings } from "../src/lib/advisor/finding-store";
import { startAdvisor } from "../src/lib/advisor/scheduler";
import type { FindingDraft } from "../src/lib/advisor/types";
import { AdvisorFixture, HOUR, NOW } from "./advisor-fixture";

const KEY = "demo:all";

function draft(value: number, lowerIsBetter = true): FindingDraft {
  return {
    key: KEY,
    check: "demo",
    severity: "warning",
    title: "Demo",
    detail: `${value}`,
    metric: { name: "demoShare", value, lowerIsBetter },
    evidence: [{ runId: 1 }],
  };
}

const NONE: ReadonlySet<string> = new Set();
const seen = (value: number, lowerIsBetter?: boolean) => ({
  drafts: [draft(value, lowerIsBetter)],
  unknownChecks: NONE,
});
const nothing = { drafts: [], unknownChecks: NONE };

function dismissed(value: number, lowerIsBetter = true): StoredFinding {
  return {
    ...draft(value, lowerIsBetter),
    status: "dismissed",
    dismissedValue: value,
    dismissedReason: "fine",
    firstSeenAt: 1,
    lastSeenAt: 1,
  };
}

describe("finding state", () => {
  test("opens, resolves, and opens again with its first sighting kept", () => {
    const opened = mergeFindings(seen(0.3), [], 10);
    expect(opened).toMatchObject([{ status: "open", firstSeenAt: 10, lastSeenAt: 10 }]);
    const resolved = mergeFindings(nothing, opened, 20);
    expect(resolved).toMatchObject([{ status: "resolved", firstSeenAt: 10, lastSeenAt: 10 }]);
    expect(mergeFindings(seen(0.3), resolved, 30)).toMatchObject([
      { status: "open", firstSeenAt: 10, lastSeenAt: 30 },
    ]);
  });

  test("an open finding keeps its state when its check could not be evaluated", () => {
    const opened = mergeFindings(seen(0.3), [], 10);
    const unknown = { drafts: [], unknownChecks: new Set(["demo"]) };
    expect(mergeFindings(unknown, opened, 20)).toEqual(opened);
  });

  test("a dismissed finding stays dismissed until it is 1.5 times worse", () => {
    const status = (value: number) => mergeFindings(seen(value), [dismissed(0.2)], 20)[0];
    expect(status(0.299)).toMatchObject({
      status: "dismissed",
      dismissedReason: "fine",
      dismissedValue: 0.2,
      metric: { value: 0.299 },
    });
    const reopened = status(0.3);
    expect(reopened.status).toBe("open");
    expect(reopened).not.toHaveProperty("dismissedReason");
    expect(reopened).not.toHaveProperty("dismissedValue");
  });

  test("worse means lower for a metric where higher is better", () => {
    const status = (value: number) =>
      mergeFindings(seen(value, false), [dismissed(0.9, false)], 20)[0].status;
    expect(status(0.61)).toBe("dismissed");
    expect(status(0.6)).toBe("open");
    expect(status(2)).toBe("dismissed");
  });

  test("dismissed at zero: the same value stays dismissed, any worse one opens", () => {
    expect(mergeFindings(seen(0), [dismissed(0)], 20)[0].status).toBe("dismissed");
    expect(mergeFindings(seen(1), [dismissed(0)], 20)[0].status).toBe("open");
  });

  test("a dismissed finding that disappears stays dismissed for its return", () => {
    const gone = mergeFindings(nothing, [dismissed(0.2)], 20);
    expect(gone).toMatchObject([{ status: "dismissed" }]);
    expect(mergeFindings(seen(0.2), gone, 30)[0].status).toBe("dismissed");
  });
});

describe("advisor evaluation", () => {
  let fixture: AdvisorFixture;
  let value: number | undefined;
  const demo: AdvisorCheck = {
    id: "demo",
    nextStep: () => "",
    run: () => ({ findings: value === undefined ? [] : [draft(value)] }),
  };
  const broken: AdvisorCheck = {
    id: "broken",
    nextStep: () => "",
    run: () => {
      throw new Error("boom");
    },
  };
  const target = (now = NOW, checks = [demo]): AdvisorTarget => ({
    ...fixture.target,
    now,
    checks,
  });

  beforeEach(() => {
    fixture = new AdvisorFixture();
    value = 0.2;
  });
  afterEach(() => fixture.dispose());

  test("reading merges the stored state and writes nothing", () => {
    expect(readAdvisor(target()).findings).toMatchObject([{ status: "open", firstSeenAt: NOW }]);
    const tables = () => fixture.db.query("SELECT name FROM sqlite_master").all();
    expect(JSON.stringify(tables())).not.toContain("advisor_findings");

    storeEvaluation(target());
    expect(readAdvisor(target(NOW + 5)).findings).toMatchObject([
      { status: "open", firstSeenAt: NOW, lastSeenAt: NOW + 5 },
    ]);
    expect(readStoredFindings(fixture.db)).toMatchObject([{ lastSeenAt: NOW }]);
  });

  test("dismisses a finding the worker has not stored yet, and reopens it", () => {
    expect(setFindingStatus(target(), KEY, { status: "dismissed", reason: "known" })).toMatchObject(
      { ok: true, finding: { status: "dismissed", dismissedReason: "known" } },
    );
    expect(readAdvisor(target()).findings).toEqual([]);
    const [shown] = readAdvisor(target(), { all: true }).findings;
    expect(shown.status).toBe("dismissed");
    expect(shown).not.toHaveProperty("dismissedValue");

    storeEvaluation(target(NOW + HOUR));
    expect(readAdvisor(target(NOW + HOUR)).findings).toEqual([]);
    value = 0.3;
    expect(readAdvisor(target(NOW + HOUR)).findings).toHaveLength(1);

    value = 0.2;
    expect(setFindingStatus(target(), KEY, { status: "open" })).toMatchObject({
      ok: true,
      finding: { status: "open" },
    });
    expect(readAdvisor(target()).findings[0]).not.toHaveProperty("dismissedReason");
  });

  test("an unknown or resolved finding cannot be changed; reopening a gone one resolves it", () => {
    expect(setFindingStatus(target(), "demo:x", { status: "dismissed" })).toEqual({
      ok: false,
      reason: "not_found",
    });
    setFindingStatus(target(), KEY, { status: "dismissed" });
    value = undefined;
    expect(setFindingStatus(target(), KEY, { status: "open" })).toMatchObject({
      finding: { status: "resolved" },
    });
    expect(setFindingStatus(target(), KEY, { status: "dismissed" })).toEqual({
      ok: false,
      reason: "resolved",
    });
  });

  test("one broken check is reported as skipped and does not hide the others", () => {
    const report = readAdvisor(target(NOW, [broken, demo]));
    expect(report.findings.map((finding) => finding.key)).toEqual([KEY]);
    expect(report.skipped).toEqual([{ check: "broken", reason: "could not be evaluated: boom" }]);
  });

  test("a database without the newer columns skips checks instead of reading zeros", () => {
    const { workspaceDir, dbPath } = fixture;
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
    const old = new Database(dbPath);
    old.run(
      "CREATE TABLE runs (id INTEGER PRIMARY KEY, origin TEXT, status TEXT, started_at INTEGER)",
    );
    for (let i = 0; i < 30; i++) {
      old.run("INSERT INTO runs (origin, status, started_at) VALUES ('task', 'failed', ?)", [
        NOW - HOUR,
      ]);
    }
    old.close();
    const report = readAdvisor({ dbPath, workspaceDir, now: NOW });
    expect(report.findings).toEqual([]);
    const missing = "this database does not record the needed data yet";
    expect(report.skipped).toEqual([
      { check: "schedule-missed", reason: missing },
      { check: "automation-failing", reason: missing },
      { check: "recurring-failure", reason: missing },
      { check: "ci-fix-no-change", reason: "0 of 10 runs needed" },
      { check: "verify-loops", reason: missing },
      { check: "automation-no-result", reason: missing },
      { check: "review-hold", reason: "0 of 10 auto-merge decisions needed" },
    ]);
  });

  test("an unreadable workspace.toml skips the schedule checks only", () => {
    writeFileSync(`${fixture.workspaceDir}/workspace.toml`, "not toml [");
    const { skipped } = readAdvisor(fixture.target);
    expect(skipped.filter(({ reason }) => reason.includes("workspace.toml"))).toHaveLength(3);
  });

  test("evaluates 100,000 runs in under two seconds", () => {
    fixture.schedule();
    const origins = ["task", "ci_fix", "auto_merge", "scheduled", "local"];
    const description = "x".repeat(2_000);
    fixture.db.transaction(() => {
      for (let i = 0; i < 100_000; i++) {
        const origin = origins[i % origins.length];
        const id = fixture.run({
          origin,
          status: i % 3 === 0 ? "failed" : "succeeded",
          ago: (i % 28) * 24 * HOUR,
          task_key: `T-${i % 5_000}`,
          repo: "web",
          pr_number: i % 4_000,
          outcome_class: "environment",
          failure_stage: "push",
          outcome_reason: "push rejected",
          ...(origin === "scheduled" ? { automation_id: "retro" } : {}),
        });
        fixture.insert("run_stages", {
          run_id: id,
          stage: "verify",
          status: "succeeded",
          detail: '{"approved":true}',
          created_at: NOW,
        });
      }
      fixture.db.run("UPDATE runs SET task_description = ?", [description]);
    })();
    const started = performance.now();
    const { findings } = readAdvisor(fixture.target);
    const elapsed = performance.now() - started;
    expect(findings.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(2_000);
  }, 60_000);
});

describe("the worker's advisor timer", () => {
  test("stores after startup, repeats, and stops", async () => {
    const fixture = new AdvisorFixture();
    fixture.runs(3, { origin: "scheduled", automation_id: "retro", status: "failed" });
    const stop = startAdvisor({ ...fixture.target, startupDelayMs: 1, intervalMs: 5 });
    try {
      const deadline = Date.now() + 5_000;
      while (readStoredFindings(fixture.db).length === 0 && Date.now() < deadline) {
        await Bun.sleep(5);
      }
      expect(readStoredFindings(fixture.db).map((finding) => finding.key)).toEqual([
        "automation-failing:retro",
      ]);
    } finally {
      stop();
      fixture.dispose();
    }
  });

  test("a failing evaluation is logged, not thrown, and the next one still runs", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const stop = startAdvisor({
      dbPath: "/nonexistent/queue.db",
      workspaceDir: "/nonexistent",
      startupDelayMs: 1,
      intervalMs: 5,
    });
    try {
      const deadline = Date.now() + 5_000;
      while (warn.mock.calls.length < 2 && Date.now() < deadline) await Bun.sleep(5);
      expect(warn.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(String(warn.mock.calls[0][0])).toContain("[advisor] evaluation failed");
    } finally {
      stop();
      warn.mockRestore();
    }
  });
});
