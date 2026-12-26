/** Findings marked as fixed: judged only by the runs that started later. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { readAdvisor, setFindingStatus, storeEvaluation } from "../src/lib/advisor/evaluate";
import { mergeFindings } from "../src/lib/advisor/finding-state";
import type { EvaluatedChecks, StoredFinding } from "../src/lib/advisor/finding-state";
import { readStoredFindings } from "../src/lib/advisor/finding-store";
import { CI_FIX_NO_CHANGES_REASON } from "../src/lib/review/ci-fix-no-changes-error";
import { AdvisorFixture, DAY, HOUR, NOW } from "./advisor-fixture";
import type { SeedRun } from "./advisor-fixture";

const KEY = "ci-fix-no-change:all";
const CAME_BACK = "came back after being marked as fixed on";
/** Marked two days before {@link NOW}. */
const MARKED = NOW - 2 * DAY;

let fixture: AdvisorFixture;
beforeEach(() => {
  fixture = new AdvisorFixture();
});
afterEach(() => fixture.dispose());

const at = (now: number) => ({ ...fixture.target, now });
const unchanged = (seed: SeedRun = {}): SeedRun => ({
  origin: "ci_fix",
  status: "failed",
  outcome_reason: `address_review: ${CI_FIX_NO_CHANGES_REASON}`,
  ...seed,
});
const repaired = (seed: SeedRun = {}): SeedRun => ({ origin: "ci_fix", ...seed });
const shown = (key = KEY, now = NOW) =>
  readAdvisor(at(now), { all: true }).findings.find((finding) => finding.key === key);
const mark = (key = KEY, now = MARKED) => setFindingStatus(at(now), key, { status: "fixed" });

describe("a share of runs", () => {
  beforeEach(() => {
    fixture.runs(12, unchanged({ ago: 5 * DAY }));
    expect(mark()).toMatchObject({
      ok: true,
      finding: { status: "fixed", fixedAt: MARKED, laterRuns: 0 },
    });
  });

  test("stays fixed with too few later runs, and counts them", () => {
    expect(shown()).toMatchObject({ status: "fixed", laterRuns: 0 });
    fixture.runs(9, unchanged());
    expect(shown()).toMatchObject({ status: "fixed", fixedAt: MARKED, laterRuns: 9 });
    expect(readAdvisor(at(NOW)).findings).toEqual([]);
    storeEvaluation(at(NOW));
    expect(readStoredFindings(fixture.db)).toMatchObject([{ status: "fixed", laterRuns: 9 }]);
  });

  test("resolves with enough good later runs, and older runs cannot open it again", () => {
    fixture.runs(10, repaired());
    for (let i = 0; i < 2; i++) {
      storeEvaluation(at(NOW));
      expect(shown()).toMatchObject({ status: "resolved", fixedAt: MARKED });
      expect(shown()).not.toHaveProperty("laterRuns");
    }
    // The later runs leave the judgement again: too little data does not count the older ones.
    fixture.db.run("DELETE FROM runs WHERE id > 14");
    expect(shown()?.status).toBe("resolved");
  });

  test("opens again when later runs reach the threshold, by their own numbers", () => {
    fixture.runs(7, repaired());
    fixture.runs(3, unchanged());
    const returned = shown();
    expect(returned).toMatchObject({
      status: "open",
      metric: { count: 3, total: 10 },
      evidence: [{ runId: 22 }, { runId: 21 }, { runId: 20 }],
    });
    expect(returned?.detail).toContain(`${CAME_BACK} 2026-11-18`);
    expect(returned).not.toHaveProperty("laterRuns");
    storeEvaluation(at(NOW));
    expect(shown()).toMatchObject({ status: "open", openedAt: NOW, detail: returned?.detail });
    expect(readStoredFindings(fixture.db)[0].detail).not.toContain(CAME_BACK);
  });

  test("opens again after it had resolved", () => {
    fixture.runs(10, repaired());
    storeEvaluation(at(NOW));
    fixture.runs(4, unchanged());
    expect(shown()?.detail).toContain(CAME_BACK);
  });

  test("a run that started before the mark never counts, however late it ended", () => {
    for (const startedAt of [MARKED - HOUR, MARKED]) {
      fixture.runs(6, () => {
        const id = fixture.run(unchanged({ ago: NOW - startedAt }));
        fixture.db.run("UPDATE runs SET finished_at = ? WHERE id = ?", [NOW, id]);
        return { origin: "task" };
      });
    }
    expect(shown()).toMatchObject({ status: "fixed", laterRuns: 0 });
  });

  test("reopening clears the mark, so all runs count again", () => {
    const reopened = setFindingStatus(at(NOW), KEY, { status: "open" });
    expect(reopened).toMatchObject({
      finding: { status: "open", openedAt: NOW, metric: { count: 12, total: 12 } },
    });
    expect(reopened).not.toHaveProperty("finding.fixedAt");
    expect(reopened).not.toHaveProperty("finding.laterRuns");
    expect(shown()?.detail).not.toContain(CAME_BACK);
  });

  test("a resolved finding can be reopened only while it has a mark to take back", () => {
    fixture.runs(10, repaired());
    expect(shown()?.status).toBe("resolved");
    // 12 of 22 runs, once the older ones count again.
    expect(setFindingStatus(at(NOW), KEY, { status: "open" })).toMatchObject({
      finding: { status: "open", metric: { count: 12, total: 22 } },
    });
    fixture.runs(40, repaired());
    expect(setFindingStatus(at(NOW), KEY, { status: "open" })).toEqual({
      ok: false,
      reason: "resolved",
    });
    expect(mark(KEY, NOW)).toEqual({ ok: false, reason: "resolved" });
  });

  test("a returned finding can be dismissed, which keeps older runs out", () => {
    fixture.runs(7, repaired());
    fixture.runs(3, unchanged());
    setFindingStatus(at(NOW), KEY, { status: "dismissed", reason: "fine" });
    storeEvaluation(at(NOW));
    expect(shown()).toMatchObject({
      status: "dismissed",
      dismissedReason: "fine",
      fixedAt: MARKED,
      metric: { value: 0.3 },
    });
    expect(shown()?.detail).not.toContain(CAME_BACK);
  });
});

test("a dismissed finding can be marked as fixed instead", () => {
  fixture.runs(12, unchanged({ ago: 5 * DAY }));
  setFindingStatus(at(MARKED), KEY, { status: "dismissed", reason: "fixed already" });
  mark();
  expect(shown()?.status).toBe("fixed");
  expect(shown()).not.toHaveProperty("dismissedReason");
  expect(readStoredFindings(fixture.db)[0]).not.toHaveProperty("dismissedValue");
});

test("an unknown key cannot be marked as fixed", () => {
  expect(mark("nope:all")).toEqual({ ok: false, reason: "not_found" });
});

test("a finding stored before findings could be marked as fixed still works", () => {
  fixture.runs(12, unchanged({ ago: 5 * DAY }));
  storeEvaluation(at(MARKED));
  expect(readStoredFindings(fixture.db)[0]).not.toHaveProperty("fixedAt");
  expect(shown()?.status).toBe("open");
  expect(mark()).toMatchObject({ finding: { status: "fixed", firstSeenAt: MARKED } });
});

test("one automation's mark does not change how another is judged", () => {
  const key = "automation-failing:retro";
  const failed = { origin: "scheduled", automation_id: "retro", status: "failed" };
  fixture.runs(4, { ...failed, ago: 3 * DAY });
  mark(key);
  fixture.runs(2, failed);
  expect(shown(key)).toMatchObject({ status: "fixed", laterRuns: 2 });
  fixture.run(failed);
  expect(shown(key)).toMatchObject({ status: "open", metric: { count: 3, total: 3 } });
  expect(shown(key)?.detail).toContain(CAME_BACK);
});

test("recurring-failure counts the later runs, and resolves when they fail otherwise", () => {
  const key = "recurring-failure:internal-address_review";
  const failure = (n: number, seed: SeedRun = {}): SeedRun => ({
    status: "failed",
    task_key: `T-${n}`,
    outcome_class: "internal",
    failure_stage: "address_review",
    ...seed,
  });
  fixture.runs(6, (i) => failure(i, { ago: 3 * DAY }));
  mark(key);
  fixture.runs(4, (i) => failure(i));
  expect(shown(key)).toMatchObject({ status: "fixed", laterRuns: 4 });
  fixture.run({ task_key: "other" });
  expect(shown(key)?.status).toBe("resolved");
  fixture.run(failure(9));
  expect(shown(key)).toMatchObject({ status: "open", metric: { count: 5, total: 6 } });
});

describe("schedule-missed, which needs no runs", () => {
  const key = "schedule-missed:retro";

  test("is judged two intervals after the mark", () => {
    fixture.schedule({ last_started_at: NOW - 10 * DAY });
    expect(mark(key)).toMatchObject({ finding: { status: "fixed", laterRuns: 0 } });
    expect(shown(key, MARKED + 11 * HOUR)?.status).toBe("fixed");
    const returned = shown(key, MARKED + 13 * HOUR);
    // Two occurrences since the mark, not the forty since the last start.
    expect(returned).toMatchObject({ status: "open", metric: { value: 2 } });
    expect(returned?.detail).toContain(CAME_BACK);
  });

  test("resolves when the schedule runs again, whatever failed to start before", () => {
    const start = { origin: "scheduled", automation_id: "retro" };
    const failedStart = {
      ...start,
      status: "failed",
      failure_stage: "start",
      outcome_class: "environment",
    };
    fixture.schedule({ last_started_at: MARKED - HOUR });
    fixture.runs(2, { ...failedStart, ago: 2 * DAY + HOUR });
    expect(mark(key)).toMatchObject({ ok: true });
    // A run still going when the finding was marked shows that the schedule is alive.
    fixture.run({ ...start, status: "in_progress", ago: 2 * DAY + 1 });
    expect(shown(key)).toMatchObject({ status: "resolved" });
    fixture.run({ ...failedStart, ago: HOUR });
    expect(shown(key)).toMatchObject({ status: "open", metric: { value: 1 } });
  });
});

test("a check whose data cannot be read keeps the mark", () => {
  fixture.runs(12, unchanged({ ago: 5 * DAY }));
  mark();
  const broken = {
    id: "ci-fix-no-change",
    nextStep: () => "",
    countRuns: () => 0,
    run: () => {
      throw new Error("boom");
    },
  };
  const { findings } = readAdvisor({ ...at(NOW), checks: [broken] }, { all: true });
  expect(findings).toMatchObject([{ status: "fixed", fixedAt: MARKED }]);
});

test("an evaluation that began before a mark or a reopening does not undo it", () => {
  const draft = {
    key: "demo:all",
    check: "demo",
    severity: "warning" as const,
    title: "Demo",
    detail: "",
    metric: { name: "demo", value: 1, lowerIsBetter: true },
    evidence: [],
  };
  const evaluated = (judgedAfter: EvaluatedChecks["judgedAfter"]): EvaluatedChecks => ({
    drafts: [draft],
    unknownChecks: new Set(),
    skippedChecks: new Set(),
    unjudgedKeys: new Set(),
    judgedAfter,
  });
  const open: StoredFinding = { ...draft, status: "open", firstSeenAt: 1, lastSeenAt: 1 };
  const fixed: StoredFinding = { ...open, status: "fixed", fixedAt: 5, laterRuns: 0 };
  const used = new Map([["demo:all", { fixedAt: 5, laterRuns: 0 }]]);
  expect(mergeFindings(evaluated(new Map()), [fixed], 9)).toEqual([fixed]);
  expect(mergeFindings({ ...evaluated(used), drafts: [] }, [open], 9)).toEqual([open]);
  expect(mergeFindings(evaluated(used), [fixed], 9)).toMatchObject([{ status: "open" }]);
});
