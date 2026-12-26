import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "fs";

import type { AdvisorCheck } from "../src/lib/advisor/check";
import { readAdvisor, setFindingStatus, storeEvaluation } from "../src/lib/advisor/evaluate";
import type { AdvisorTarget } from "../src/lib/advisor/evaluate";
import { mergeFindings } from "../src/lib/advisor/finding-state";
import type { EvaluatedChecks, StoredFinding } from "../src/lib/advisor/finding-state";
import { readStoredFindings } from "../src/lib/advisor/finding-store";
import { startAdvisor } from "../src/lib/advisor/scheduler";
import type { FindingDraft } from "../src/lib/advisor/types";
import { ADVISOR_TOML, AdvisorFixture, HOUR, NOW } from "./advisor-fixture";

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
const NO_MARKS: EvaluatedChecks["judgedAfter"] = new Map();
const seen = (value: number, lowerIsBetter?: boolean) => ({
  drafts: [draft(value, lowerIsBetter)],
  unknownChecks: NONE,
  skippedChecks: NONE,
  unjudgedKeys: NONE,
  judgedAfter: NO_MARKS,
});
const nothing = { ...seen(0), drafts: [] };
const DEMO: ReadonlySet<string> = new Set(["demo"]);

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
    const unknown = { ...nothing, unknownChecks: DEMO };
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

  test("a share dismissed near its maximum reopens at the maximum, and stays dismissed there", () => {
    const status = (value: number, from: number) => {
      const evaluated = seen(value);
      evaluated.drafts[0].metric.max = 1;
      return mergeFindings(evaluated, [dismissed(from)], 20)[0].status;
    };
    expect(status(0.999, 0.7)).toBe("dismissed");
    expect(status(1, 0.7)).toBe("open");
    expect(status(1, 1)).toBe("dismissed");
    // Without a maximum, 1.5 times worse is the only threshold.
    expect(mergeFindings(seen(1), [dismissed(0.7)], 20)[0].status).toBe("dismissed");
  });

  test("a dismissal ends when the problem clears, so its return opens it", () => {
    const gone = mergeFindings(nothing, [dismissed(0.2)], 20);
    expect(gone).toMatchObject([{ status: "resolved" }]);
    expect(gone[0]).not.toHaveProperty("dismissedReason");
    expect(gone[0]).not.toHaveProperty("dismissedValue");
    expect(mergeFindings(seen(0.2), gone, 30)[0].status).toBe("open");
  });

  test("a dismissal survives a check that could not tell", () => {
    const stored = [dismissed(0.2)];
    expect(mergeFindings({ ...nothing, unknownChecks: DEMO }, stored, 20)).toEqual(stored);
    expect(mergeFindings({ ...nothing, skippedChecks: DEMO }, stored, 20)).toEqual(stored);
    expect(mergeFindings({ ...nothing, unjudgedKeys: new Set([KEY]) }, stored, 20)).toEqual(stored);
    const other = { ...nothing, unjudgedKeys: new Set(["demo:other"]) };
    expect(mergeFindings(other, stored, 20)).toMatchObject([{ status: "resolved" }]);
  });
});

describe("advisor evaluation", () => {
  let fixture: AdvisorFixture;
  let value: number | undefined;
  const demo: AdvisorCheck = {
    id: "demo",
    nextStep: () => "",
    countRuns: () => 0,
    run: () => ({ findings: value === undefined ? [] : [draft(value)] }),
  };
  const broken: AdvisorCheck = {
    id: "broken",
    nextStep: () => "",
    countRuns: () => 0,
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

  const DAY = 24 * HOUR;
  const shown = (now: number) => readAdvisor(target(now), { all: true }).findings[0];

  test("a finding is undated until its opening is stored, then keeps that date", () => {
    for (const now of [NOW, NOW + 20 * HOUR]) {
      expect(shown(now).status).toBe("open");
      expect(shown(now)).not.toHaveProperty("openedAt");
    }
    storeEvaluation(target(NOW + DAY));
    storeEvaluation(target(NOW + 2 * DAY));
    expect(shown(NOW + 3 * DAY)).toMatchObject({ firstSeenAt: NOW + DAY, openedAt: NOW + DAY });
  });

  test("a resolved finding that returns is dated from its return", () => {
    storeEvaluation(target());
    value = undefined;
    storeEvaluation(target(NOW + DAY));
    expect(shown(NOW + DAY).status).toBe("resolved");
    expect(shown(NOW + DAY)).not.toHaveProperty("openedAt");
    value = 0.2;
    expect(shown(NOW + 60 * DAY)).toMatchObject({ status: "open", firstSeenAt: NOW });
    expect(shown(NOW + 60 * DAY)).not.toHaveProperty("openedAt");
    storeEvaluation(target(NOW + 60 * DAY));
    storeEvaluation(target(NOW + 61 * DAY));
    expect(shown(NOW + 61 * DAY)).toMatchObject({ firstSeenAt: NOW, openedAt: NOW + 60 * DAY });
  });

  test("a dismissal keeps the opening date, unless reopening resolves the finding", () => {
    setFindingStatus(target(), KEY, { status: "dismissed" });
    expect(setFindingStatus(target(NOW + DAY), KEY, { status: "open" })).toMatchObject({
      finding: { status: "open", openedAt: NOW },
    });
    setFindingStatus(target(NOW + DAY), KEY, { status: "dismissed" });
    const skipping: AdvisorCheck = { ...demo, run: () => ({ skipped: "too little data" }) };
    const change = setFindingStatus(target(NOW + DAY, [skipping]), KEY, { status: "open" });
    expect(change).toMatchObject({ finding: { status: "resolved" } });
    expect(change).not.toHaveProperty("finding.openedAt");
  });

  test("an open finding stored without an opening date counts from its first sighting", () => {
    storeEvaluation(target());
    fixture.db.run("UPDATE advisor_findings SET finding = json_remove(finding, '$.openedAt')");
    expect(shown(NOW + DAY).openedAt).toBe(NOW);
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

  test("an unknown or resolved finding cannot be changed", () => {
    expect(setFindingStatus(target(), "demo:x", { status: "dismissed" })).toEqual({
      ok: false,
      reason: "not_found",
    });
    setFindingStatus(target(), KEY, { status: "dismissed" });
    value = undefined;
    for (const status of ["open", "dismissed"] as const) {
      expect(setFindingStatus(target(), KEY, { status })).toEqual({
        ok: false,
        reason: "resolved",
      });
    }
  });

  test("reopening a dismissed finding its check has too little data for resolves it", () => {
    setFindingStatus(target(), KEY, { status: "dismissed" });
    const skipping: AdvisorCheck = { ...demo, run: () => ({ skipped: "too little data" }) };
    expect(setFindingStatus(target(NOW, [skipping]), KEY, { status: "open" })).toMatchObject({
      finding: { status: "resolved" },
    });
  });

  test("an automation dismissed while always failing is reported again after a recovery", () => {
    const key = "automation-failing:retro";
    const retro = { origin: "scheduled", automation_id: "retro" };
    const open = () => readAdvisor(fixture.target).findings.map((finding) => finding.key);
    fixture.runs(3, { ...retro, status: "failed" });
    expect(setFindingStatus(fixture.target, key, { status: "dismissed" })).toMatchObject({
      finding: { status: "dismissed", metric: { value: 1, max: 1 } },
    });
    fixture.runs(2, { ...retro, status: "failed" });
    storeEvaluation(fixture.target);
    expect(open()).toEqual([]);

    fixture.runs(20, retro);
    storeEvaluation(fixture.target);
    expect(readStoredFindings(fixture.db)).toMatchObject([{ key, status: "resolved" }]);
    fixture.runs(3, { ...retro, status: "failed" });
    expect(open()).toEqual([key]);
  });

  test("a dismissal does not depend on whether another automation has enough runs", () => {
    fixture.dispose();
    fixture = new AdvisorFixture(ADVISOR_TOML.replace("enabled = false", "enabled = true"));
    const key = "automation-failing:retro";
    const failed = { origin: "scheduled", automation_id: "retro", status: "failed" };
    const evaluateAt = (now: number) => {
      const at = { ...fixture.target, now };
      storeEvaluation(at);
      const { findings, skipped } = readAdvisor(at, { all: true });
      return {
        status: findings.find((finding) => finding.key === key)?.status,
        skipped: skipped.filter(({ check }) => check === "automation-failing"),
      };
    };
    fixture.run({ ...failed, ago: 29 * 24 * HOUR });
    fixture.runs(2, failed);
    fixture.runs(5, { origin: "scheduled", automation_id: "off" });
    expect(setFindingStatus(fixture.target, key, { status: "dismissed" }).ok).toBe(true);
    expect(evaluateAt(NOW)).toEqual({ status: "dismissed", skipped: [] });
    // The oldest failure leaves the window.
    const later = NOW + 2 * 24 * HOUR;
    expect(evaluateAt(later)).toEqual({
      status: "dismissed",
      skipped: [{ check: "automation-failing", key, reason: "2 of 3 runs needed" }],
    });
    fixture.run(failed);
    expect(evaluateAt(later)).toEqual({ status: "dismissed", skipped: [] });
  });

  test("a dismissed silent cron stays dismissed across its next occurrence", () => {
    const at = (day: number, hour: number, minute: number, second = 0) =>
      new Date(2026, 10, day, hour, minute, second).getTime();
    fixture.dispose();
    fixture = new AdvisorFixture(ADVISOR_TOML.replace('interval = "6h"', 'cron = "0 9 * * *"'));
    fixture.schedule({
      schedule_spec: "cron:0 9 * * *",
      registered_at: at(1, 0, 0),
      last_started_at: at(10, 9, 0, 5),
    });
    const key = "schedule-missed:retro";
    const read = (now: number) => readAdvisor({ ...fixture.target, now }, { all: true }).findings;
    const before = { ...fixture.target, now: at(14, 8, 59) };
    expect(setFindingStatus(before, key, { status: "dismissed" })).toMatchObject({
      finding: { status: "dismissed", metric: { value: 3 } }, // the 11th, 12th and 13th
    });
    expect(read(at(14, 9, 1))).toMatchObject([{ status: "dismissed", metric: { value: 4 } }]);
    expect(read(at(15, 8, 59))).toMatchObject([{ status: "dismissed", metric: { value: 4 } }]);
    expect(read(at(15, 9, 1))).toMatchObject([{ status: "open", metric: { value: 5 } }]);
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

  test("reads a large history with a fixed number of queries, without the large columns", () => {
    fixture.schedule();
    const origins = ["task", "ci_fix", "auto_merge", "scheduled", "local"];
    const seed = (count: number) =>
      fixture.db.transaction(() => {
        for (let i = 0; i < count; i++) {
          const origin = origins[i % origins.length];
          const id = fixture.run({
            origin,
            status: i % 3 === 0 ? "failed" : "succeeded",
            ago: (i % 28) * 24 * HOUR,
            task_key: `T-${i}`,
            repo: "web",
            pr_number: i,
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
      })();
    /** The SQL one evaluation runs. */
    const queries = (): string[] => {
      const spy = spyOn(Database.prototype, "query");
      try {
        expect(readAdvisor(fixture.target).findings.length).toBeGreaterThan(0);
        return spy.mock.calls.map(([sql]) => String(sql));
      } finally {
        spy.mockRestore();
      }
    };
    seed(500);
    const small = queries();
    seed(4_500);
    expect(small.some((sql) => sql.includes("FROM run_stages"))).toBe(true);
    expect(queries()).toEqual(small);
    expect(small.filter((sql) => /task_description|\*\s+FROM runs\b/.test(sql))).toEqual([]);
  });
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
