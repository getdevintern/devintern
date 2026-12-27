import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { automationFailing } from "../src/lib/advisor/checks/automation-failing";
import { automationNoResult } from "../src/lib/advisor/checks/automation-no-result";
import { ciFixNoChange } from "../src/lib/advisor/checks/ci-fix-no-change";
import { ADVISOR_CHECKS } from "../src/lib/advisor/checks/index";
import { recurringFailure } from "../src/lib/advisor/checks/recurring-failure";
import { WorkerState } from "../src/lib/state/worker-state";
import { reviewHold } from "../src/lib/advisor/checks/review-hold";
import { scheduleMissed } from "../src/lib/advisor/checks/schedule-missed";
import { verifyLoops } from "../src/lib/advisor/checks/verify-loops";
import { AdvisorData } from "../src/lib/advisor/data";
import { CI_FIX_NO_CHANGES_REASON } from "../src/lib/review/ci-fix-no-changes-error";
import { ADVISOR_TOML, AdvisorFixture, DAY, HOUR, NOW } from "./advisor-fixture";
import type { SeedRun } from "./advisor-fixture";

let fixture: AdvisorFixture;
beforeEach(() => {
  fixture = new AdvisorFixture();
});
afterEach(() => fixture.dispose());

/** Replace the fixture's workspace.toml. */
function loadConfig(toml: string): void {
  fixture.dispose();
  fixture = new AdvisorFixture(toml);
}

const retro = (seed: SeedRun = {}): SeedRun => ({
  origin: "scheduled",
  automation_id: "retro",
  repo: "web",
  ...seed,
});

describe("schedule-missed", () => {
  const failedStart = retro({
    status: "failed",
    failure_stage: "start",
    outcome_class: "environment",
  });
  const KEY = "schedule-missed:retro";

  test("reports silence of more than two intervals, not of two", () => {
    fixture.schedule({ last_started_at: NOW - 12 * HOUR });
    expect(fixture.keys(scheduleMissed)).toEqual([]);
    fixture.db.run("UPDATE automation_schedules SET last_started_at = ?", [NOW - 12 * HOUR - 1]);
    const result = fixture.check(scheduleMissed);
    expect(result).toMatchObject({
      findings: [
        {
          key: KEY,
          severity: "warning",
          metric: { name: "missedOccurrences", value: 2, lowerIsBetter: true },
          evidence: [{ automationId: "retro" }],
        },
      ],
    });
  });

  test("needs the schedule to be known for two intervals", () => {
    fixture.schedule({ registered_at: NOW - 12 * HOUR + 1 });
    fixture.run(failedStart);
    expect(fixture.check(scheduleMissed)).toHaveProperty("skipped");
    fixture.db.run("UPDATE automation_schedules SET registered_at = ?", [NOW - 12 * HOUR]);
    expect(fixture.keys(scheduleMissed)).toEqual([KEY]);
  });

  test("a schedule never registered, or registered with another spec, is not judged", () => {
    expect(fixture.check(scheduleMissed)).toHaveProperty("skipped");
    fixture.schedule({ schedule_spec: "interval:1h" });
    expect(fixture.check(scheduleMissed)).toHaveProperty("skipped");
  });

  test("reports a failed start until a later run succeeds", () => {
    fixture.schedule({ last_started_at: NOW - HOUR });
    const id = fixture.run({ ...failedStart, ago: 2 * HOUR });
    expect(fixture.check(scheduleMissed)).toMatchObject({
      findings: [
        { key: KEY, metric: { value: 1 }, evidence: [{ automationId: "retro" }, { runId: id }] },
      ],
    });
    fixture.run(retro({ ago: HOUR }));
    expect(fixture.keys(scheduleMissed)).toEqual([]);
  });

  test("a queued retry of the failed start is not a miss yet", () => {
    fixture.schedule({
      last_started_at: NOW - HOUR,
      catch_up_pending: 1,
      next_due_at: NOW + 60_000,
    });
    fixture.run(failedStart);
    expect(fixture.keys(scheduleMissed)).toEqual([]);
  });

  test("a queued catch-up hides only the failed start it retries", () => {
    fixture.schedule({
      last_started_at: NOW - HOUR,
      catch_up_pending: 1,
      next_due_at: NOW + HOUR,
    });
    const older = fixture.run({ ...failedStart, ago: 3 * DAY });
    const newer = fixture.run({ ...failedStart, ago: 2 * DAY });
    expect(fixture.check(scheduleMissed)).toMatchObject({
      findings: [{ metric: { value: 1 }, evidence: [{ automationId: "retro" }, { runId: older }] }],
    });
    const both = {
      findings: [
        {
          metric: { value: 2 },
          evidence: [{ automationId: "retro" }, { runId: newer }, { runId: older }],
        },
      ],
    };
    // The catch-up is for a later occurrence, skipped for a usage limit without a run.
    fixture.db.run("UPDATE automation_schedules SET last_scheduled_at = ?", [NOW - HOUR]);
    expect(fixture.check(scheduleMissed)).toMatchObject(both);
    // Or for a later run that was deferred.
    fixture.db.run("UPDATE automation_schedules SET last_scheduled_at = NULL");
    fixture.run(retro({ status: "deferred" }));
    expect(fixture.check(scheduleMissed)).toMatchObject(both);
  });

  test("a usage-limit deferral and a run still going are not misses", () => {
    fixture.schedule({ last_started_at: NOW - 3 * DAY, deferred_until: NOW - HOUR });
    expect(fixture.keys(scheduleMissed)).toEqual([]);
    fixture.db.run("UPDATE automation_schedules SET deferred_until = NULL");
    expect(fixture.keys(scheduleMissed)).toEqual([KEY]);
    fixture.run(retro({ status: "in_progress", ago: 3 * DAY }));
    expect(fixture.keys(scheduleMissed)).toEqual([]);
  });

  test("measures a cron's own intervals", () => {
    loadConfig(ADVISOR_TOML.replace('interval = "6h"', 'cron = "0 0 * * 1"'));
    // Weekly: 9 days of silence is one missed Monday, 3 weeks is more than two.
    fixture.schedule({ schedule_spec: "cron:0 0 * * 1", last_started_at: NOW - 9 * DAY });
    expect(fixture.keys(scheduleMissed)).toEqual([]);
    fixture.db.run("UPDATE automation_schedules SET last_started_at = ?", [NOW - 19 * DAY]);
    expect(fixture.keys(scheduleMissed)).toEqual([KEY]);
  });

  test("counts the real occurrences of an irregular cron, up to a limit", () => {
    const at = (day: number, hour: number, minute = 0) =>
      new Date(2026, 10, day, hour, minute).getTime();
    const missed = (cron: string, now: number) => {
      const id = "retro";
      loadConfig(ADVISOR_TOML.replace('interval = "6h"', `cron = "${cron}"`));
      fixture.schedule({
        schedule_spec: `cron:${cron}`,
        registered_at: at(1, 0),
        last_started_at: at(10, 9, 1),
      });
      const data = new AdvisorData(fixture.db, now, [
        { id, runKey: id, kind: "automation", schedule: { cron } },
      ]);
      const result = scheduleMissed.run(data);
      return "findings" in result ? result.findings[0]?.metric.value : undefined;
    };
    // 10:00 on the 10th, then two a day.
    expect(missed("0 9,10 * * *", at(14, 8, 59))).toBe(7);
    expect(missed("0 9,10 * * *", at(14, 10, 30))).toBe(9);
    expect(missed("* * * * *", at(20, 0))).toBe(1_000);
  });

  test("an estimation sweep that finds nothing to estimate is not silent", () => {
    loadConfig(`
[defaults]
tracker = "linear"
[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"
[[estimations]]
id = "sizes"
enabled = true
interval = "6h"
query = "estimate is empty"
`);
    fixture.schedule({ automation_id: "estimation:sizes", last_started_at: NOW - HOUR });
    expect(fixture.keys(scheduleMissed)).toEqual([]);
    fixture.db.run("UPDATE automation_schedules SET last_started_at = ?", [NOW - 2 * DAY]);
    expect(fixture.keys(scheduleMissed)).toEqual(["schedule-missed:estimation:sizes"]);
    // Before starts were recorded there is no way to tell.
    fixture.db.run(
      "UPDATE automation_schedules SET last_started_at = NULL, registered_at = NULL, last_scheduled_at = ?",
      [NOW - 2 * DAY],
    );
    expect(fixture.check(scheduleMissed)).toHaveProperty("skipped");
  });

  test("names a schedule it cannot judge beside one it can", () => {
    loadConfig(ADVISOR_TOML.replace("enabled = false", "enabled = true"));
    fixture.schedule({ last_started_at: NOW - HOUR });
    fixture.schedule({ automation_id: "off", registered_at: NOW - HOUR });
    expect(fixture.check(scheduleMissed)).toEqual({
      findings: [],
      unjudged: [{ key: "schedule-missed:off", reason: "not known for 2 of its intervals" }],
    });
  });

  test("ignores disabled automations", () => {
    fixture.schedule({ last_started_at: NOW - HOUR });
    fixture.schedule({ automation_id: "off" });
    expect(fixture.keys(scheduleMissed)).toEqual([]);
  });
});

describe("automation-failing", () => {
  const failed = retro({ status: "failed" });

  test("needs three runs, then reports three failures in a row", () => {
    fixture.runs(2, failed);
    expect(fixture.check(automationFailing)).toEqual({ skipped: "2 of 3 runs needed" });
    fixture.run(failed);
    expect(fixture.check(automationFailing)).toMatchObject({
      findings: [{ key: "automation-failing:retro", metric: { value: 1, count: 3, total: 3 } }],
    });
  });

  test("a success among the last three clears the streak", () => {
    fixture.runs(2, failed);
    fixture.run(retro());
    fixture.run(failed);
    // 3 of 4 failed, but a share needs five runs.
    expect(fixture.keys(automationFailing)).toEqual([]);
  });

  test("reports half of five or more, not less", () => {
    fixture.runs(3, failed);
    fixture.runs(4, retro());
    expect(fixture.keys(automationFailing)).toEqual([]); // 3 of 7
    fixture.run(failed);
    expect(fixture.keys(automationFailing)).toEqual(["automation-failing:retro"]); // 4 of 8
  });

  test("clean worker stops, old runs and disabled automations do not count", () => {
    fixture.runs(3, { ...failed, clean_stop: 1 });
    fixture.runs(3, { ...failed, ago: 31 * DAY });
    fixture.runs(3, { ...failed, automation_id: "off" });
    expect(fixture.check(automationFailing)).toEqual({ skipped: "0 of 3 runs needed" });
  });
});

describe("automation-no-result", () => {
  /** `count` runs, successful by default, that share `hours` of agent time. */
  function quietRuns(count: number, hours: number, seed: SeedRun = {}): number[] {
    return fixture.runs(count, retro(seed)).map((id) => {
      fixture.insert("run_agent_usage", {
        run_id: id,
        step: "implement",
        harness: "claude-code",
        started_at: NOW - HOUR,
        duration_ms: (hours * HOUR) / count,
      });
      return id;
    });
  }

  test("reports eight runs and two hours without a result, as information", () => {
    quietRuns(8, 2);
    const result = fixture.check(automationNoResult);
    expect(result).toMatchObject({
      findings: [
        { key: "automation-no-result:retro", severity: "info", metric: { value: 2, count: 8 } },
      ],
    });
    expect(JSON.stringify(result)).toContain("quiet maintenance job can be healthy");
  });

  test("too few runs or too little agent time is too little data", () => {
    quietRuns(7, 7);
    expect(fixture.check(automationNoResult)).toEqual({
      skipped: "7 of 8 runs needed",
    });
    fixture.run(retro());
    fixture.db.run("UPDATE run_agent_usage SET duration_ms = 60000");
    expect(fixture.check(automationNoResult)).toEqual({ skipped: "0.1 of 2 agent hours needed" });
  });

  test("runs that did not succeed count toward both minimums", () => {
    quietRuns(4, 1);
    quietRuns(1, 0.25, { status: "failed" });
    quietRuns(1, 0.25, { status: "escalated" });
    quietRuns(1, 0.25, { status: "abandoned" });
    // Neither an interrupted run nor one still going has an outcome.
    quietRuns(1, 1, { status: "failed", clean_stop: 1 });
    quietRuns(1, 1, { status: "in_progress" });
    expect(fixture.check(automationNoResult)).toEqual({ skipped: "7 of 8 runs needed" });
    const [last] = quietRuns(1, 0.2, { status: "failed" });
    expect(fixture.check(automationNoResult)).toEqual({ skipped: "1.9 of 2 agent hours needed" });
    fixture.db.run("UPDATE run_agent_usage SET duration_ms = ? WHERE run_id = ?", [
      0.25 * HOUR,
      last ?? null,
    ]);
    expect(fixture.check(automationNoResult)).toMatchObject({
      findings: [{ key: "automation-no-result:retro", metric: { value: 2, count: 8 } }],
    });
    expect(fixture.keys(automationFailing)).toEqual([]);
  });

  test("names an automation with too few runs or hours beside one it can judge", () => {
    loadConfig(ADVISOR_TOML.replace("enabled = false", "enabled = true"));
    quietRuns(8, 2);
    const key = "automation-no-result:off";
    fixture.runs(7, retro({ automation_id: "off" }));
    const findings = [{ key: "automation-no-result:retro" }];
    expect(fixture.check(automationNoResult)).toMatchObject({
      findings,
      unjudged: [{ key, reason: "7 of 8 runs needed" }],
    });
    fixture.run(retro({ automation_id: "off" }));
    expect(fixture.check(automationNoResult)).toMatchObject({
      findings,
      unjudged: [{ key, reason: "0 of 2 agent hours needed" }],
    });
  });

  test("a PR, a delegated task or a suggestion is a result", () => {
    const [first] = quietRuns(8, 4);
    const clears = (undo: string) => {
      expect(fixture.keys(automationNoResult)).toEqual([]);
      fixture.db.run(undo);
      expect(fixture.keys(automationNoResult)).toEqual(["automation-no-result:retro"]);
    };
    fixture.db.run("UPDATE runs SET pr_number = 7 WHERE id = ?", [first]);
    clears("UPDATE runs SET pr_number = NULL");
    fixture.insert("injected_tasks", {
      task_key: "local-1",
      repo: "web",
      title: "Follow-up",
      task_file: "x.md",
      actor: "tester",
      created_at: NOW,
      parent_run_id: first,
    });
    clears("DELETE FROM injected_tasks");
    fixture.insert("run_suggestions", {
      run_id: first,
      suggestion_id: "s1",
      title: "Do it",
      body: "Because.",
      kind: "task",
    });
    clears("DELETE FROM run_suggestions");
  });
});

describe("ci-fix-no-change", () => {
  const unchanged: SeedRun = {
    origin: "ci_fix",
    status: "failed",
    outcome_reason: `ci-fix: ${CI_FIX_NO_CHANGES_REASON}`,
  };

  test("needs ten runs", () => {
    fixture.runs(9, unchanged);
    expect(fixture.check(ciFixNoChange)).toEqual({ skipped: "9 of 10 runs needed" });
  });

  test("reports a quarter, not less", () => {
    fixture.runs(3, unchanged);
    fixture.runs(10, { origin: "ci_fix" });
    expect(fixture.keys(ciFixNoChange)).toEqual([]);
    fixture.db.run("DELETE FROM runs WHERE id = 13");
    expect(fixture.keys(ciFixNoChange)).toEqual(["ci-fix-no-change:all"]);
  });

  test("reports the contract's example numbers", () => {
    fixture.runs(19, unchanged);
    fixture.runs(56, { origin: "ci_fix" });
    fixture.runs(5, { ...unchanged, clean_stop: 1 });
    expect(fixture.check(ciFixNoChange)).toMatchObject({
      findings: [
        {
          metric: {
            name: "ciFixNoChangeShare",
            value: 0.253,
            count: 19,
            total: 75,
            lowerIsBetter: true,
          },
          evidence: [19, 18, 17, 16, 15].map((runId) => ({ runId })),
        },
      ],
    });
  });
});

describe("verify-loops", () => {
  function verifiedRuns(count: number, rounds: number, seed: SeedRun = {}): void {
    for (const id of fixture.runs(count, seed)) {
      for (let i = 0; i < rounds; i++) {
        fixture.insert("run_stages", {
          run_id: id,
          stage: "verify",
          status: "succeeded",
          detail: JSON.stringify({ approved: i === rounds - 1 }),
          created_at: NOW - HOUR,
        });
      }
    }
  }

  test("needs twenty verified task runs", () => {
    verifiedRuns(19, 3);
    fixture.runs(5, {}); // never verified: unknown, not zero rounds
    verifiedRuns(5, 3, { origin: "scheduled" });
    expect(fixture.check(verifyLoops)).toEqual({ skipped: "19 of 20 verified task runs needed" });
  });

  test("reports a quarter with three rounds, not less, and not two rounds", () => {
    verifiedRuns(4, 3);
    verifiedRuns(12, 1);
    verifiedRuns(4, 2);
    expect(fixture.keys(verifyLoops)).toEqual([]);
    verifiedRuns(1, 4);
    expect(fixture.keys(verifyLoops)).toEqual([]); // 5 of 21
    verifiedRuns(1, 3);
    expect(fixture.check(verifyLoops)).toMatchObject({
      findings: [{ key: "verify-loops:all", metric: { value: 0.273, count: 6, total: 22 } }],
    });
  });

  test("reports exactly a quarter of exactly twenty runs", () => {
    verifiedRuns(5, 3);
    verifiedRuns(15, 1);
    expect(fixture.check(verifyLoops)).toMatchObject({
      findings: [{ key: "verify-loops:all", metric: { value: 0.25, count: 5, total: 20 } }],
    });
  });
});

describe("recurring-failure", () => {
  const KEY = "recurring-failure:environment-push";
  /** A failure of task `T-<n>`. */
  const failure = (n: number, seed: SeedRun = {}): SeedRun => ({
    status: "failed",
    task_key: `T-${n}`,
    repo: "web",
    outcome_class: "environment",
    failure_stage: "push",
    outcome_reason: "push rejected",
    ...seed,
  });

  test("reports five runs of three tasks, not four runs or two tasks", () => {
    fixture.run({ task_key: "other" });
    fixture.runs(4, (i) => failure(i));
    expect(fixture.keys(recurringFailure)).toEqual([]);
    fixture.run(failure(0));
    expect(fixture.check(recurringFailure)).toMatchObject({
      findings: [{ key: KEY, metric: { value: 5, count: 5, total: 6 } }],
    });
    fixture.db.run("UPDATE runs SET task_key = 'T-0' WHERE task_key = 'T-3'");
    expect(fixture.check(recurringFailure)).toMatchObject({
      findings: [
        {
          key: KEY,
          detail: expect.stringContaining("5 runs of 3 tasks"),
          metric: { value: 5, count: 5, total: 6 },
        },
      ],
    });
    fixture.db.run("UPDATE runs SET task_key = 'T-0' WHERE task_key = 'T-2'");
    expect(fixture.keys(recurringFailure)).toEqual([]);
  });

  test("names the cause most runs share, and none without one", () => {
    const enospc = (i: number) =>
      `push: ENOSPC: no space left on device, open '/tmp/worktree-${i}/task.md'`;
    fixture.runs(10, (i) => failure(i, { outcome_reason: i === 4 ? "timed out" : enospc(i) }));
    const detail = '10 runs of 10 tasks in 14 days ended at stage "push" (environment).';
    expect(fixture.check(recurringFailure)).toMatchObject({
      findings: [{ detail: `${detail} 9 of 10: no space left on device.` }],
    });
    fixture.db.run("UPDATE runs SET outcome_reason = NULL");
    expect(fixture.check(recurringFailure)).toMatchObject({ findings: [{ detail }] });
  });

  test("needs five runs within fourteen days", () => {
    fixture.runs(4, (i) => failure(i));
    fixture.runs(3, (i) => failure(i + 4, { ago: 15 * DAY }));
    expect(fixture.check(recurringFailure)).toEqual({
      skipped: "4 of 5 runs needed in 14 days",
    });
  });

  test("leaves out usage limits, clean stops and auto-merge holds", () => {
    fixture.runs(5, { task_key: "ok" });
    fixture.runs(5, (i) => failure(i, { outcome_reason: "Claude usage limit reached" }));
    fixture.runs(5, (i) => failure(i, { clean_stop: 1 }));
    fixture.runs(5, (i) =>
      failure(i, { origin: "auto_merge", status: "escalated", outcome_class: "review_hold" }),
    );
    expect(fixture.keys(recurringFailure)).toEqual([]);
  });

  test("leaves out a failure whose task succeeded later, not one that succeeded before", () => {
    fixture.run({ task_key: "T-0", repo: "web" });
    fixture.runs(5, (i) => failure(i));
    expect(fixture.keys(recurringFailure)).toEqual([KEY]);
    fixture.run({ task_key: "T-0", repo: "web" });
    expect(fixture.keys(recurringFailure)).toEqual([]);
  });

  describe("runs the agent reported as blocked", () => {
    const BLOCKED_KEY = "recurring-failure:agent-implementation";
    const url = (repo: string, n: number) => `https://github.com/acme/${repo}/pull/${n}`;
    const blockedRun = (n: number, seed: SeedRun = {}): SeedRun =>
      failure(n, {
        status: "escalated",
        outcome_class: "agent",
        failure_stage: "implementation",
        outcome_reason: "blocked: the link check failed",
        pr_number: n + 1,
        pr_url: url("web", n + 1),
        ...seed,
      });

    /** Register the PRs of runs 0-4 in `repo`, as the worker does. */
    function registerPrs(repo: string, close?: "merged" | "closed" | "unknown"): void {
      const state = new WorkerState(fixture.dbPath);
      for (let number = 1; number <= 5; number++) {
        state.recordAgentPr({ repo: `acme/${repo}`, prNumber: number });
        if (close) {
          state.markAgentPrClosed(`acme/${repo}`, number, close === "unknown" ? undefined : close);
        }
      }
      state.close();
    }

    test("do not count once their PR merged", () => {
      fixture.runs(5, (i) => blockedRun(i));
      registerPrs("web", "merged");
      expect(fixture.keys(recurringFailure)).toEqual([]);
    });

    test.each([undefined, "closed", "unknown"] as const)("count with a PR that is %s", (close) => {
      fixture.runs(5, (i) => blockedRun(i));
      registerPrs("web", close);
      expect(fixture.keys(recurringFailure)).toEqual([BLOCKED_KEY]);
    });

    test("count when the merged PR of that number is in another repository", () => {
      fixture.runs(5, (i) => blockedRun(i));
      registerPrs("web");
      registerPrs("api", "merged");
      expect(fixture.keys(recurringFailure)).toEqual([BLOCKED_KEY]);
    });

    test("a merged PR does not excuse other failures", () => {
      fixture.runs(5, (i) => blockedRun(i, { outcome_reason: "implementation incomplete" }));
      registerPrs("web", "merged");
      expect(fixture.keys(recurringFailure)).toEqual([BLOCKED_KEY]);
    });

    test("count in a database without the PR table or its URL column", () => {
      fixture.runs(5, (i) => blockedRun(i));
      fixture.db.run("DROP TABLE IF EXISTS agent_prs");
      expect(fixture.keys(recurringFailure)).toEqual([BLOCKED_KEY]);
      fixture.db.run("CREATE TABLE agent_prs (repo TEXT, pr_number INTEGER, state TEXT)");
      expect(fixture.keys(recurringFailure)).toEqual([BLOCKED_KEY]);
    });
  });

  test("all runs of one automation are one task", () => {
    fixture.runs(6, (i) => failure(i, retro({ task_key: `retro-${i}` })));
    expect(fixture.keys(recurringFailure)).toEqual([]);
  });

  describe("CI repairs", () => {
    const CI_KEY = "recurring-failure:internal-address_review";
    const repair = (n: number, seed: SeedRun = {}): SeedRun =>
      failure(n, {
        origin: "ci_fix",
        outcome_class: "internal",
        failure_stage: "address_review",
        outcome_reason: "address_review: no space left on device",
        ...seed,
      });

    test.each([CI_FIX_NO_CHANGES_REASON, `address_review: ${CI_FIX_NO_CHANGES_REASON}`])(
      "leaves out no-change repairs: %s",
      (outcome_reason) => {
        fixture.runs(6, (i) => repair(i, { outcome_reason }));
        expect(fixture.keys(recurringFailure)).toEqual([]);
      },
    );

    test("no-change repairs do not help other failures reach a threshold", () => {
      const unchanged = { outcome_reason: `address_review: ${CI_FIX_NO_CHANGES_REASON}` };
      fixture.runs(4, (i) => repair(i));
      fixture.runs(3, (i) => repair(i + 4, unchanged));
      expect(fixture.keys(recurringFailure)).toEqual([]); // 4 runs of 4 tasks
      fixture.run(repair(0));
      expect(fixture.check(recurringFailure)).toMatchObject({
        findings: [{ key: CI_KEY, metric: { value: 5, count: 5, total: 8 } }],
      });
      fixture.db.run(
        "UPDATE runs SET task_key = 'T-0' WHERE task_key IN ('T-2', 'T-3') AND outcome_reason LIKE '%no space%'",
      );
      expect(fixture.keys(recurringFailure)).toEqual([]); // 5 runs of 2 tasks
    });

    test("names a group of only CI repairs, not a mixed or other one", () => {
      fixture.runs(10, (i) => repair(i % 4));
      expect(fixture.check(recurringFailure)).toMatchObject({
        findings: [
          {
            key: CI_KEY,
            title: "CI repairs keep failing",
            detail:
              '10 CI repair runs of 4 tasks in 14 days ended at stage "address_review" (internal). ' +
              "10 of 10: no space left on device.",
          },
        ],
      });
      const plain = (count: number) => ({
        findings: [
          {
            key: CI_KEY,
            title: 'Runs keep ending at "address_review"',
            detail: `${count} runs of 4 tasks in 14 days ended at stage "address_review" (internal). ${count} of ${count}: no space left on device.`,
          },
        ],
      });
      fixture.run(repair(0, { origin: "pr_mention" }));
      expect(fixture.check(recurringFailure)).toMatchObject(plain(11));
      fixture.db.run("DELETE FROM runs WHERE origin = 'ci_fix'");
      fixture.runs(9, (i) => repair(i % 4, { origin: "pr_mention" }));
      expect(fixture.check(recurringFailure)).toMatchObject(plain(10));
    });
  });
});

describe("review-hold", () => {
  const decision = (pr: number, seed: SeedRun = {}): SeedRun => ({
    origin: "auto_merge",
    repo: "acme/web",
    pr_number: pr,
    ...seed,
  });
  const held = (pr: number, reason = "agent review: touches billing"): SeedRun =>
    decision(pr, { status: "escalated", outcome_reason: reason });

  test("reports ten PRs that are 40%, not nine and not less than 40%", () => {
    fixture.runs(9, (i) => held(i));
    fixture.run(decision(100));
    expect(fixture.keys(reviewHold)).toEqual([]);
    fixture.run(held(9));
    fixture.runs(14, (i) => decision(101 + i));
    expect(fixture.check(reviewHold)).toMatchObject({
      findings: [
        {
          key: "review-hold:agent-review",
          severity: "info",
          metric: { value: 0.4, count: 10, total: 25 },
        },
      ],
    });
    fixture.run(decision(200));
    expect(fixture.keys(reviewHold)).toEqual([]);
  });

  test("needs ten decisions", () => {
    fixture.runs(9, (i) => held(i));
    expect(fixture.check(reviewHold)).toEqual({ skipped: "9 of 10 auto-merge decisions needed" });
  });

  test("counts a PR once, by its latest decision, and different holds apart", () => {
    fixture.runs(12, () => held(1));
    fixture.runs(9, (i) => held(i + 1));
    fixture.runs(9, (i) => held(i + 20, "Ready gate: 1 check failed"));
    expect(fixture.keys(reviewHold)).toEqual([]);
    fixture.run(held(10));
    expect(fixture.keys(reviewHold)).toEqual(["review-hold:agent-review"]);
    fixture.run(decision(10));
    expect(fixture.keys(reviewHold)).toEqual([]);
  });
});

test("every check has its own id, and no next step suggests loosening a protection", () => {
  const ids = ADVISOR_CHECKS.map((check) => check.id);
  expect(new Set(ids).size).toBe(7);
  for (const check of ADVISOR_CHECKS) {
    const step = check.nextStep({
      key: `${check.id}:subject`,
      check: check.id,
      severity: "warning",
      status: "open",
      title: "",
      detail: "",
      metric: { name: "x", value: 1, lowerIsBetter: true },
      evidence: [],
      firstSeenAt: 0,
      lastSeenAt: 0,
    });
    expect(step).not.toMatch(
      /sandbox|secret|token|access|policy|polic|safe.path|deny|disable|relax|loosen|allow|skip/i,
    );
  }
});
