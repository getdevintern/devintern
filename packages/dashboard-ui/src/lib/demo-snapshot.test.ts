import { expect, test } from "bun:test";

import type { RunRecord } from "@/lib/api";
import type { NotificationListResponse } from "@/lib/api-notifications";
import {
  answerDemoNotifications,
  demoNotifications,
  filterRecordedRuns,
  isRunDetailUrl,
  isRunListUrl,
  parseSnapshotMeta,
  pruneUnrecordedLineage,
  rebaseTimestamps,
  snapshotFile,
  withDemoMergedPrs,
  withDemoShipped,
} from "@/lib/demo-snapshot";

test("maps API URLs to stable, static-host-safe snapshot files", () => {
  expect(snapshotFile("/api/overview")).toBe("data/api/overview.json");
  expect(snapshotFile("/api/runs/30")).toBe("data/api/runs/30.json");
  expect(snapshotFile("/api/agent-prs?state=merged")).toBe("data/api/agent-prs.state-merged.json");
  // Params are sorted, and the viewer's time zone never selects a recording.
  expect(snapshotFile("/api/stats?window=7d&tz=Europe%2FBerlin")).toBe(
    "data/api/stats.window-7d.json",
  );
  expect(snapshotFile("/api/x?b=2&a=1")).toBe(snapshotFile("/api/x?a=1&b=2"));
  expect(snapshotFile("/api/runs/3/harness-logs/" + encodeURIComponent("2026 a:b.log"))).toBe(
    "data/api/runs/3/harness-logs/2026_a_b.log.json",
  );
  expect(snapshotFile("/api/runs/3/artifacts/abc/file?download=1")).toBe(
    "data/api/runs/3/artifacts/abc/file.bin",
  );
});

test("refuses URLs outside /api, including ones that climb out of it", () => {
  expect(snapshotFile("/assets/index.js")).toBeNull();
  expect(snapshotFile("/api/%2E%2E/%2E%2E/etc/passwd")).toBeNull();
  expect(snapshotFile("/api/runs/.../x")).toBe("data/api/runs/___/x.json");
});

test("detects the run list URL", () => {
  expect(isRunListUrl("/api/runs?limit=5")).toBe(true);
  expect(isRunListUrl("/api/runs/5")).toBe(false);
});

function run(id: number, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    origin: "task",
    status: "succeeded",
    startedAt: id,
    taskKey: `T-${id}`,
    ...overrides,
  };
}

test("answers run list queries with the server's filters and paging", () => {
  const all = [
    run(5, { status: "failed" }),
    run(4, { origin: "scheduled", automationId: "triage" }),
    run(3),
    run(2, { origin: "scheduled", automationId: "triage" }),
    run(1, { taskKey: "T-3" }),
  ];
  expect(filterRecordedRuns(all, "/api/runs").runs.map((r) => r.id)).toEqual([5, 4, 3, 2, 1]);
  expect(filterRecordedRuns(all, "/api/runs?status=failed")).toEqual({ runs: [all[0]!], total: 1 });
  expect(
    filterRecordedRuns(all, "/api/runs?automationId=triage&origin=scheduled").runs.map((r) => r.id),
  ).toEqual([4, 2]);
  expect(filterRecordedRuns(all, "/api/runs?taskKey=T-3").runs.map((r) => r.id)).toEqual([3, 1]);
  const page = filterRecordedRuns(all, "/api/runs?limit=2&offset=2");
  expect(page.runs.map((r) => r.id)).toEqual([3, 2]);
  expect(page.total).toBe(5);
});

test("answers run searches like the server", () => {
  const all = [
    run(4, { taskTitle: "Fix the DEVPORT default" }),
    run(3, { prNumber: 1222, repo: "acme/web" }),
    run(2, { prNumber: 12, branch: "feature/t-2-login" }),
    run(1, { status: "failed", repo: "acme/web" }),
  ];
  const ids = (query: string) =>
    filterRecordedRuns(all, `/api/runs?${new URLSearchParams(query)}`).runs.map((r) => r.id);
  expect(ids("search=dev_port")).toEqual([4]);
  expect(ids("search=%231222")).toEqual([3]);
  expect(ids("search=122")).toEqual([]);
  expect(ids("search=LOGIN")).toEqual([2]);
  expect(ids("search=acme/web&status=failed")).toEqual([1]);
});

test("moves epoch-ms and ISO timestamps exactly and date keys by whole weeks", () => {
  const day = 86_400_000;
  const recordedAt = Date.parse("2026-11-20T10:00:00.000Z");
  const shift = 9 * day + 3_600_000; // rounds to one week for date-only keys
  const body = {
    generatedAt: recordedAt,
    durationMs: 1_440_000,
    pid: 4242,
    worker: { startedAt: "2026-11-20T09:00:00.000Z" },
    runsPerWeek: [{ weekStart: "2026-11-16", count: 3 }],
    label: "not a date",
  };
  expect(rebaseTimestamps(body, shift)).toEqual({
    generatedAt: recordedAt + shift,
    durationMs: 1_440_000,
    pid: 4242,
    worker: { startedAt: "2026-11-29T10:00:00.000Z" },
    runsPerWeek: [{ weekStart: "2026-11-23", count: 3 }],
    label: "not a date",
  });
});

test("leaves date-only keys alone while the shift is under half a week", () => {
  expect(rebaseTimestamps({ day: "2026-11-16" }, 2 * 86_400_000)).toEqual({ day: "2026-11-16" });
});

test("fills merged-PR stats in recordings that predate the fields", () => {
  const recordedAt = Date.parse("2026-11-25T12:00:00Z");
  const body = {
    window: "7d",
    stats: {
      totals: { runs: 5 },
      runsPerWeek: [
        { weekStart: "2026-11-16", count: 2 },
        { weekStart: "2026-11-23", count: 3 },
      ],
    },
  };
  const merged = [
    { mergedAt: Date.parse("2026-11-24T10:00:00Z") },
    { mergedAt: Date.parse("2026-11-23T09:00:00Z") },
    { mergedAt: Date.parse("2026-11-10T09:00:00Z") }, // outside 7d
    {}, // merged before merge times were recorded
  ];
  expect(withDemoMergedPrs(body, merged, recordedAt)).toEqual({
    window: "7d",
    stats: {
      totals: { runs: 5 },
      runsPerWeek: [
        { weekStart: "2026-11-16", count: 2 },
        { weekStart: "2026-11-23", count: 3 },
      ],
      mergedPrs: 2,
      mergedPrsPerWeek: [
        { weekStart: "2026-11-16", count: 0 },
        { weekStart: "2026-11-23", count: 2 },
      ],
    },
  });
});

test("includes merge-only weeks so the weekly series sums to mergedPrs", () => {
  const recordedAt = Date.parse("2026-11-25T12:00:00Z");
  const body = {
    window: "30d",
    stats: { runsPerWeek: [{ weekStart: "2026-11-23", count: 3 }] },
  };
  // 2026-11-16 has no run starts but a merge landed in it.
  const merged = [
    { mergedAt: Date.parse("2026-11-24T10:00:00Z") },
    { mergedAt: Date.parse("2026-11-17T09:00:00Z") },
  ];
  const result = withDemoMergedPrs(body, merged, recordedAt) as {
    stats: { mergedPrs: number; mergedPrsPerWeek: { weekStart: string; count: number }[] };
  };
  expect(result.stats.mergedPrs).toBe(2);
  expect(result.stats.mergedPrsPerWeek).toEqual([
    { weekStart: "2026-11-16", count: 1 },
    { weekStart: "2026-11-23", count: 1 },
  ]);
  expect(result.stats.mergedPrsPerWeek.reduce((sum, week) => sum + week.count, 0)).toBe(
    result.stats.mergedPrs,
  );
});

test("counts undated merges only for the all window", () => {
  const body = { window: "all", stats: { runsPerWeek: [] } };
  const mergedAt = Date.parse("2026-11-24T10:00:00Z");
  expect(withDemoMergedPrs(body, [{}, { mergedAt }], 1000)).toEqual({
    window: "all",
    stats: {
      runsPerWeek: [],
      mergedPrs: 2,
      mergedPrsPerWeek: [{ weekStart: "2026-11-23", count: 1 }],
    },
  });
});

test("leaves a recording that already has merged-PR stats unchanged", () => {
  const body = {
    window: "all",
    stats: { mergedPrs: 7, mergedPrsPerWeek: [{ weekStart: "2026-11-23", count: 7 }] },
  };
  expect(withDemoMergedPrs(body, [{ mergedAt: 1 }], 0)).toBe(body);
});

test("fills a deduplicated shipped metric in recordings that predate it", () => {
  const recordedAt = Date.parse("2026-11-25T12:00:00Z");
  const at = (iso: string) => Date.parse(iso);
  const body = {
    window: "30d",
    stats: {
      mergedPrs: 3,
      mergedPrsPerWeek: [
        { weekStart: "2026-11-16", count: 1 },
        { weekStart: "2026-11-23", count: 2 },
      ],
    },
  };
  const run = (fields: Partial<RunRecord>): RunRecord =>
    ({
      id: 1,
      origin: "task",
      status: "succeeded",
      startedAt: at("2026-11-24T10:00:00Z"),
      ...fields,
    }) as RunRecord;
  const runs = [
    // Agent PR opened by a task, then auto-merged twice: one autoMerged.
    run({ repo: "acme/web", prNumber: 1 }),
    run({ origin: "auto_merge", repo: "acme/web", prNumber: 1 }),
    run({ origin: "auto_merge", repo: "acme/web", prNumber: 1 }),
    // Teammate PR auto-merged twice: counts once.
    run({ origin: "auto_merge", repo: "acme/web", prNumber: 50 }),
    run({ origin: "auto_merge", repo: "Acme/Web", prNumber: 50 }),
    // Held teammate PR: not a merge.
    run({ origin: "auto_merge", status: "escalated", repo: "acme/web", prNumber: 51 }),
    // Teammate PR auto-merged outside the window.
    run({
      origin: "auto_merge",
      repo: "acme/web",
      prNumber: 52,
      startedAt: at("2026-10-01T10:00:00Z"),
    }),
    // Automation runs: one counted, one with a PR, one no-op, one estimate.
    run({ origin: "scheduled", automationId: "audit", startedAt: at("2026-11-17T08:00:00Z") }),
    run({ origin: "scheduled", automationId: "deps", prUrl: "https://github.com/acme/web/pull/9" }),
    run({ origin: "manual", automationId: "audit", outcomeReason: "noop: nothing to update" }),
    run({ origin: "estimate", automationId: "estimates" }),
  ];
  expect(withDemoShipped(body, runs, recordedAt)).toEqual({
    ...body,
    stats: {
      ...body.stats,
      shipped: {
        total: 3 + 1 + 1,
        mergedPrs: 3,
        autoMerged: 1,
        teamPrsAutoMerged: 1,
        automationRuns: 1,
        perWeek: [
          { weekStart: "2026-11-16", mergedPrs: 1, teamPrsAutoMerged: 0, automationRuns: 1 },
          { weekStart: "2026-11-23", mergedPrs: 2, teamPrsAutoMerged: 1, automationRuns: 0 },
        ],
      },
    },
  });
  const recorded = { window: "all", stats: { shipped: { total: 9 } } };
  expect(withDemoShipped(recorded, runs, recordedAt)).toBe(recorded);
});

test("parses snapshot metadata", () => {
  expect(parseSnapshotMeta({ exportedAt: 5 })).toEqual({ exportedAt: 5 });
  expect(parseSnapshotMeta({ exportedAt: "5" })).toBeNull();
  expect(parseSnapshotMeta(null)).toBeNull();
});

test("recognizes run detail URLs", () => {
  expect(isRunDetailUrl("/api/runs/30")).toBe(true);
  expect(isRunDetailUrl("/api/runs/30/artifacts")).toBe(false);
  expect(isRunDetailUrl("/api/runs")).toBe(false);
});

test("keeps recorded lineage inside the recording", () => {
  const detail = {
    run: { id: 2 },
    lineage: {
      parent: { runId: 99, origin: "scheduled", status: "succeeded", relation: "delegated" },
      spawned: [
        { kind: "delegated_task", id: 1, taskKey: "local-a", latestRunId: 3 },
        { kind: "delegated_task", id: 2, taskKey: "local-b", latestRunId: 98 },
        { kind: "tracker_issue", key: "DEV-1" },
        { kind: "follow_up_run", runId: 97, origin: "ci_fix", status: "failed", startedAt: 1 },
        { kind: "follow_up_run", runId: 3, origin: "ci_fix", status: "failed", startedAt: 1 },
      ],
    },
  };
  const pruned = pruneUnrecordedLineage(detail, new Set([2, 3])) as typeof detail;
  expect(pruned.lineage.parent).toBeNull();
  expect(JSON.parse(JSON.stringify(pruned.lineage.spawned))).toEqual([
    { kind: "delegated_task", id: 1, taskKey: "local-a", latestRunId: 3 },
    { kind: "delegated_task", id: 2, taskKey: "local-b" },
    { kind: "tracker_issue", key: "DEV-1" },
    { kind: "follow_up_run", runId: 3, origin: "ci_fix", status: "failed", startedAt: 1 },
  ]);
  // A detail without lineage (older recording) passes through unchanged.
  expect(pruneUnrecordedLineage({ run: { id: 1 } }, new Set())).toEqual({ run: { id: 1 } });
});

const DEMO_NOW = 1_795_000_000_000;
const DEMO_RUNS: RunRecord[] = [
  {
    id: 41,
    origin: "scheduled",
    automationId: "docs-drift",
    status: "succeeded",
    repo: "acme/docs",
    startedAt: DEMO_NOW - 3_600_000,
  },
  {
    id: 30,
    origin: "error_monitor",
    status: "escalated",
    repo: "acme/web",
    startedAt: DEMO_NOW - 7_200_000,
  },
  {
    id: 22,
    origin: "task",
    taskKey: "PRD-214",
    status: "escalated",
    repo: "acme/web",
    outcomeReason: "Asked for clarification",
    startedAt: DEMO_NOW - 9_000_000,
  },
  {
    id: 12,
    origin: "task",
    status: "succeeded",
    repo: "acme/sdk",
    prNumber: 92,
    prUrl: "https://github.com/acme/sdk/pull/92",
    startedAt: DEMO_NOW - 10_000_000,
  },
];

test("demo notifications include a large grouped escalation and a work_spawned rollup", () => {
  const rows = demoNotifications(DEMO_RUNS, DEMO_NOW);
  const grouped = rows.find((row) => row.kind === "escalated" && row.count > 50);
  expect(grouped?.runId).toBe(30);
  expect(grouped?.severity).toBe("high");
  const spawned = rows.find((row) => row.kind === "work_spawned");
  // The rollup points at the run that delegated work, whose detail has lineage.
  expect(spawned?.runId).toBe(41);
  expect(rows.find((row) => row.kind === "escalated" && row.count === 1)?.runId).toBe(22);
  expect(rows.some((row) => row.resolvedAt !== undefined)).toBe(true);
  // Newest first, unique ids, every run link points at a recorded run.
  const ids = new Set(rows.map((row) => row.id));
  expect(ids.size).toBe(rows.length);
  expect(rows.map((row) => row.updatedAt)).toEqual(
    rows.map((row) => row.updatedAt).sort((a, b) => b - a),
  );
  const recorded = new Set(DEMO_RUNS.map((run) => run.id));
  for (const link of rows.flatMap((row) => row.links)) {
    if (link.runId !== undefined) expect(recorded.has(link.runId)).toBe(true);
  }
});

test("demo notifications still render without recorded runs", () => {
  const rows = demoNotifications([], DEMO_NOW);
  expect(rows.some((row) => row.count > 50)).toBe(true);
  expect(rows.every((row) => row.runId === undefined)).toBe(true);
});

test("answers notification reads with the server's filters", () => {
  const rows = demoNotifications(DEMO_RUNS, DEMO_NOW);
  const needsYou = answerDemoNotifications(
    rows,
    "/api/notifications?unresolved=true&severity=high&limit=2",
  ) as NotificationListResponse;
  expect(needsYou.notifications).toHaveLength(2);
  expect(needsYou.total).toBe(
    rows.filter((row) => row.severity === "high" && row.resolvedAt === undefined).length,
  );
  expect(needsYou.notifications.every((row) => row.severity === "high")).toBe(true);
  const all = answerDemoNotifications(rows, "/api/notifications") as NotificationListResponse;
  expect(all.total).toBe(rows.length);
  const counts = answerDemoNotifications(rows, "/api/notifications/unread-count");
  expect(counts).toEqual({
    unread: rows.filter((row) => row.readAt === undefined && row.resolvedAt === undefined).length,
    unreadHigh: rows.filter(
      (row) => row.readAt === undefined && row.resolvedAt === undefined && row.severity === "high",
    ).length,
  });
  expect(answerDemoNotifications(rows, "/api/notifications/mutes")).toEqual({ mutes: [] });
  expect(answerDemoNotifications(rows, "/api/runs")).toBeNull();
});
