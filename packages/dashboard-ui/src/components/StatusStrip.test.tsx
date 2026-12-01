import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  DailyCapItem,
  HarnessAlertPill,
  WorkerStatusIndicator,
  scheduleLabel,
  queueLabel,
  queueTitle,
  showMissingDatabaseBanner,
} from "@/components/StatusStrip";
import type { DailyCapStatus, WorkerResponse, WorkerStatus } from "@/lib/api";

function render(worker: WorkerStatus): string {
  return renderToStaticMarkup(createElement(WorkerStatusIndicator, { worker }));
}

const mixedQueue: WorkerResponse["queue"] = {
  pending: 1,
  processing: 0,
  failed: 0,
  injected: { pending: 2, running: 1 },
  retries: { pending: 1, running: 0 },
};

test("a live worker lock shows running with its pid", () => {
  const html = render({ status: "running", pid: 4242 });

  expect(html.replace(/<[^>]+>/g, "")).toContain("worker running");
  expect(html).toContain(" (pid 4242)");
  // The running state drives the green chip styling.
  expect(html).toContain('data-state="running"');
});

test("a stale worker lock (dead pid) shows stopped", () => {
  const html = render({ status: "stopped", pid: 999999999 });

  expect(html.replace(/<[^>]+>/g, "")).toContain("worker stopped");
  expect(html).toContain('data-state="stopped"');
});

test("an undeterminable worker says unknown instead of claiming stopped", () => {
  const html = render({ status: "unknown" });

  // No lock file in any known location (different directory than the worker)
  // must not be reported as a stopped worker.
  expect(html.replace(/<[^>]+>/g, "")).toContain("worker status unknown");
  expect(html.replace(/<[^>]+>/g, "")).not.toContain("worker stopped");
  expect(html).toContain("title=");
});

test("an unverifiable pid-namespace lock says the lock exists, not that none was found", () => {
  const html = render({
    status: "unknown",
    reason: "pid-namespace",
    pid: 4242,
    lockFile: "/home/u/.devintern/.worker.lock",
  });

  expect(html).toContain('data-state="unknown"');
  expect(html.replace(/<[^>]+>/g, "")).toContain("worker status unknown");
  expect(html).toContain("(pid 4242)");
  expect(html).toContain("another PID namespace");
  expect(html).toContain("/home/u/.devintern/.worker.lock");
  expect(html).not.toContain("No worker lock file was found");
});

test("an unknown status without a reason keeps the no-lock-found explanation", () => {
  expect(render({ status: "unknown" })).toContain("No worker lock file was found");
});

test("the queued count includes relay deliveries, ad-hoc tasks, and scheduled retries", () => {
  expect(queueLabel(mixedQueue)).toBe("5 queued");

  const title = queueTitle(mixedQueue);
  expect(title).toContain("1 webhook delivery");
  expect(title).toContain("3 ad-hoc tasks");
  expect(title).toContain("1 scheduled retry");
});

test("failed deliveries are appended to the queued count and breakdown", () => {
  const queue: WorkerResponse["queue"] = { ...mixedQueue, failed: 2 };

  expect(queueLabel(queue)).toBe("5 queued, 2 failed");
  expect(queueTitle(queue)).toContain("2 failed deliveries");
});

test("queued workspace work suppresses the no-database banner", () => {
  // A fresh project can have no history DB while the workspace worker's queue
  // DB already holds pending injected rows.
  expect(showMissingDatabaseBanner({ dbMissing: true, queueDbMissing: false })).toBe(false);
  // Only when BOTH databases are absent does the banner make sense.
  expect(showMissingDatabaseBanner({ dbMissing: true, queueDbMissing: true })).toBe(true);
  expect(showMissingDatabaseBanner({ dbMissing: false, queueDbMissing: true })).toBe(false);
  expect(showMissingDatabaseBanner({ dbMissing: false, queueDbMissing: false })).toBe(false);
});

test("the harness pill reads as paused when the whole chain is exhausted", () => {
  const now = new Date(2026, 10, 13, 12, 0, 0).getTime();
  const html = renderToStaticMarkup(
    createElement(HarnessAlertPill, {
      alert: { kind: "exhausted", resumesAt: now + 2 * 60 * 60_000 },
      now,
    }),
  );

  expect(html).toContain('href="#/"');
  expect(html).toContain("agents paused until");
  expect(html).toContain('data-state="exhausted"');
  expect(html).toContain("work resumes in 2h");
});

test("the harness pill names a single limited harness", () => {
  const html = renderToStaticMarkup(
    createElement(HarnessAlertPill, { alert: { kind: "limited", names: ["claude"] }, now: 0 }),
  );

  expect(html).toContain("claude limited");
  expect(html).toContain('data-state="limited"');
});

test("the harness pill flags a quota nothing has confirmed since its limit", () => {
  const html = renderToStaticMarkup(
    createElement(HarnessAlertPill, {
      alert: { kind: "unconfirmed", names: ["opencode"] },
      now: 0,
    }),
  );

  expect(html).toContain("opencode quota unconfirmed");
  expect(html).toContain('data-state="unconfirmed"');
});

test("the window item is short enough for a one-row strip", () => {
  const now = new Date(2026, 10, 13, 12, 0, 0).getTime();
  const closesAt = new Date(2026, 10, 13, 19, 0, 0).getTime();
  const schedule = {
    enabled: true,
    pickupAllowed: true,
    active: ["09:00-19:00"],
    blocked: [],
    timezone: "UTC",
    catchUpMissed: true,
    manualRequested: false,
    nextChange: { at: closesAt, kind: "close" as const },
  };
  const clock = new Date(closesAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  expect(scheduleLabel(schedule, now)).toBe(`window closes ${clock}`);
  expect(scheduleLabel({ ...schedule, pickupAllowed: false }, now)).toBe(
    `paused · window opens ${clock}`,
  );
});

const CAP_NOW = new Date(2026, 10, 13, 12, 0, 0).getTime();
const capBase: DailyCapStatus = {
  runs: 12,
  agentMinutes: 95,
  dayStart: new Date(2026, 10, 13).getTime(),
  resetsAt: new Date(2026, 10, 14).getTime(),
};

function renderCap(cap: DailyCapStatus): string {
  return renderToStaticMarkup(createElement(DailyCapItem, { cap, now: CAP_NOW }));
}

test("without any cap set the daily cap item renders nothing", () => {
  expect(renderCap(capBase)).toBe("");
});

test("a daily cap with room shows today's usage for each configured cap", () => {
  const runsOnly = renderCap({ ...capBase, maxRunsPerDay: 20 });
  expect(runsOnly).toContain("12/20 runs today");
  expect(runsOnly).not.toContain("agent min");
  expect(runsOnly).toContain("strip-item-shrink");
  expect(runsOnly).toContain("max_runs_per_day");
  expect(runsOnly).not.toContain("harness-pill");

  const both = renderCap({ ...capBase, maxRunsPerDay: 20, maxAgentMinutesPerDay: 480 });
  expect(both).toContain("12/20 runs · 95/480 agent min today");
  expect(both).toContain("max_agent_minutes_per_day");
});

test("a reached daily cap is a warning pill with the reset time and reason", () => {
  const html = renderCap({
    ...capBase,
    runs: 20,
    maxRunsPerDay: 20,
    reached: "daily cap reached: 20/20 runs (max_runs_per_day)",
  });

  expect(html).toContain("harness-pill");
  expect(html).toContain('data-state="daily-cap"');
  expect(html).toContain("daily cap reached · resumes ");
  expect(html).toContain("20/20 runs (max_runs_per_day)");
  expect(html).toContain("Running jobs continue");
});
