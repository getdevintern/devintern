import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText } from "@devintern/utils";
import { startWorkerAccessMonitor } from "../src/worker";
import { createAccessEvents } from "../src/lib/notifications/access-events";
import { kindAllowed, severityAllowed } from "../src/lib/notifications/delivery/policy";
import type { RecapStatsReader } from "../src/lib/notifications/delivery/recap-stats";
import { NotificationStore } from "../src/lib/notifications/store";
import type { DashboardStats } from "../src/lib/observability/dashboard-stats";
import { WorkerState } from "../src/lib/state/worker-state";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-12-27T14:00:00Z");

const stats = (mergedPrs: number, busyMs: number): DashboardStats =>
  ({
    mergedPrs,
    activity: { cells: [{ weekday: 0, hour: 10, busyMs }] },
  }) as unknown as DashboardStats;

const trial = (hoursLeft: number) => ({
  valid: true,
  source: "trial" as const,
  message: "Pilot active",
  trialEndsAt: new Date(NOW + hoursLeft * HOUR).toISOString(),
});
const PAID = { valid: true, source: "license-key" as const, message: "ok" };
const denial = (retryable?: boolean) => ({
  valid: false,
  source: "none" as const,
  message: "No license",
  retryable,
});

let dir: string;
let dbPath: string;
let states: WorkerState[];
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "access-events-"));
  dbPath = join(dir, "queue.db");
  states = [];
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  for (const state of states) state.close();
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

/** One worker process: its own state connection and observer. */
function worker(
  readStats: RecapStatsReader = () => stats(14, 22 * HOUR),
  now: () => number = () => NOW,
) {
  const meta = new WorkerState(dbPath);
  states.push(meta);
  return createAccessEvents({
    dbPath,
    meta,
    timeZone: () => "UTC",
    now,
    readStats,
  });
}

function withStore<T>(work: (store: NotificationStore) => T): T {
  const db = new Database(dbPath);
  try {
    return work(new NotificationStore(db));
  } finally {
    db.close();
  }
}

const rows = () => withStore((store) => store.list().notifications);
const open = () => rows().filter((row) => row.resolvedAt === undefined);

describe("Pilot ending notice", () => {
  test("is stored once at 72 hours or less, not before", () => {
    const observe = worker();
    observe(trial(73));
    expect(rows()).toEqual([]);

    observe(trial(72));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      kind: "worker_access",
      severity: "high",
      count: 1,
      title: "Your Worker Pilot ends in 3 days (Dec 30, 14:00)",
      body:
        "In the last 14 days: 14 PRs merged and 22h of agent time. After the Pilot, private " +
        "repositories need a Solo or Team license; running jobs finish first. Public " +
        "repositories can stay on the free tier. Add a license: https://devintern.com/pricing, " +
        "then set LICENSE_KEY in the workspace .env.",
    });
  });

  test("survives external channels whole: one line under the cause limit, nothing redacted", () => {
    worker(() => stats(1_234, 1_200 * HOUR))(trial(72));
    const body = rows()[0]!.body!;
    expect(body).not.toContain("\n");
    expect(body.length).toBeLessThanOrEqual(300);
    expect(redactText(body)).toBe(body);
  });

  test("is not repeated by later checks, a restart, or after being resolved", () => {
    const observe = worker();
    observe(trial(60));
    observe(trial(60));
    worker()(trial(60));
    withStore((store) => store.resolve(rows()[0]!.id));
    observe(trial(60));
    worker()(trial(60));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.count).toBe(1);
  });

  test("says hours under a day and leaves zero totals out", () => {
    worker(() => stats(0, 0))(trial(5));
    expect(rows()[0]!.title).toContain("ends in 5 hours");
    expect(rows()[0]!.body).toStartWith("After the Pilot,");
  });

  test("is still stored when stats cannot be read", () => {
    worker(() => {
      throw new Error("unreadable");
    })(trial(48));
    expect(rows()[0]!.body).toStartWith("After the Pilot,");
  });

  test("reads real stats from the workspace database by default", () => {
    const meta = new WorkerState(dbPath);
    states.push(meta);
    createAccessEvents({ dbPath, meta, timeZone: () => "UTC", now: () => NOW })(trial(48));
    expect(rows()).toHaveLength(1);
  });

  test.each([
    ["a paid license", PAID],
    ["the public-repository tier", { ...PAID, source: "entitlement" as const }],
  ])("is resolved by %s", (_name, result) => {
    const observe = worker();
    observe(trial(48));
    observe(result);
    expect(open()).toEqual([]);
    expect(rows()).toHaveLength(1);
  });

  test("ignores a Pilot that has not started", () => {
    worker()({ valid: true, source: "trial", message: "available", trialAvailable: true });
    worker()(undefined);
    expect(withStore(() => rows())).toEqual([]);
  });
});

describe("paused notice", () => {
  test("is stored at once for a denial that is not retryable, and only once", () => {
    const observe = worker();
    observe(denial());
    observe(denial());
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      severity: "high",
      count: 1,
      title: "The worker is not taking new work",
      body: "No license. Running jobs may finish. Work resumes on its own once access is back.",
    });
  });

  test("waits for the recheck of a retryable denial", () => {
    const observe = worker();
    observe(denial(true));
    observe(PAID);
    observe(denial(true));
    expect(rows()).toEqual([]);
    observe(denial(true));
    expect(open()).toHaveLength(1);
  });

  test("is resolved when access returns, including after a restart", () => {
    worker()(denial());
    worker()(PAID);
    expect(open()).toEqual([]);
  });

  test("replaces the Pilot notice only once the Pilot has ended", () => {
    let now = NOW;
    const observe = worker(undefined, () => now);
    observe(trial(48));
    observe(denial());
    expect(open()).toHaveLength(2);

    now = NOW + 49 * HOUR;
    observe(denial());
    expect(open().map((row) => row.title)).toEqual(["The worker is not taking new work"]);
  });

  test("is not sent for the public-repository tier", () => {
    worker()({ valid: true, source: "entitlement", message: "Free for public repositories" });
    expect(rows()).toEqual([]);
  });

  test("both notices pass a default channel's filters", () => {
    const observe = worker();
    observe(trial(48));
    observe(denial());
    const channel = { minSeverity: "high" as const, excludeKinds: [] };
    for (const row of rows()) {
      expect(kindAllowed(channel as never, row.kind)).toBe(true);
      expect(severityAllowed(channel as never, row.severity)).toBe(true);
    }
  });
});

test("a failing notification store does not change pausing or resuming", async () => {
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  const events: string[] = [];
  let result = denial() as { valid: boolean; message: string };
  const meta = new WorkerState(dbPath);
  states.push(meta);
  const monitor = startWorkerAccessMonitor({
    acquirers: [
      {
        name: "poll:test",
        start: () => void events.push("start"),
        stop: () => void events.push("stop"),
      },
    ],
    check: async () => result,
    onResult: createAccessEvents({
      dbPath: join(dir, "missing", "queue.db"),
      meta,
      timeZone: () => "UTC",
    }),
  });
  try {
    await monitor.checkNow();
    result = PAID;
    await monitor.checkNow();
    expect(events).toEqual(["stop", "start"]);
    expect(warn.mock.calls.flat().join("\n")).toContain("Notification (worker-access) failed");
  } finally {
    monitor.stop();
    log.mockRestore();
  }
});
