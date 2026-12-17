import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { DashboardData, handleRunDetail } from "../src/lib/observability/dashboard-api";
import { readNewerAttempt } from "../src/lib/state/run-newer-attempt";
import { RunStore } from "../src/lib/state/run-recorder";
import type { RunMeta, RunRecord } from "../src/lib/state/run-recorder";

describe("readNewerAttempt", () => {
  let dir: string;
  let path: string;
  let store: RunStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "newer-attempt-"));
    path = join(dir, "runs.db");
    store = new RunStore(path);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function add(meta: Partial<RunMeta>): RunRecord {
    const id = store.createRun({ origin: "task", ...meta } as RunMeta);
    return store.getRun(id) as RunRecord;
  }

  test("returns the newest later run for the same task, with the count", () => {
    const first = add({ taskKey: "PRD-214", repo: "acme/web" });
    add({ taskKey: "PRD-214", repo: "acme/web" });
    const newest = add({ taskKey: "PRD-214", repo: "acme/web" });
    expect(readNewerAttempt(path, first)).toEqual({
      id: newest.id,
      status: "in_progress",
      startedAt: newest.startedAt,
      count: 2,
    });
    expect(readNewerAttempt(path, newest)).toBeUndefined();
  });

  test("excludes the same task key under a different origin", () => {
    const first = add({ taskKey: "PRD-214", repo: "acme/web" });
    add({ taskKey: "PRD-214", repo: "acme/web", origin: "estimate" });
    expect(readNewerAttempt(path, first)).toBeUndefined();
  });

  test("a task run counts as a newer attempt at an error monitor run, and vice versa", () => {
    const work = { taskKey: "SEN-1", repo: "acme/web" };
    const first = add({ ...work, origin: "error_monitor" });
    const retried = add({ ...work, origin: "task" });
    expect(readNewerAttempt(path, first)).toMatchObject({ id: retried.id, count: 1 });
    const regression = add({ ...work, origin: "error_monitor" });
    expect(readNewerAttempt(path, retried)).toMatchObject({ id: regression.id, count: 1 });
  });

  test("links an automation run to its re-runs, including a re-run of the re-run", () => {
    const automation = { automationId: "nightly", repo: "acme/web" };
    const first = add({ ...automation, origin: "scheduled", taskKey: "nightly-1" });
    add({ ...automation, origin: "scheduled", taskKey: "nightly-2" });
    const data = new DashboardData({ dbPath: path, queueDbPath: path, workspaceDir: dir });
    const detail = () =>
      (handleRunDetail(data, String(first.id)).body as { newerAttempt?: unknown }).newerAttempt;
    expect(detail()).toBeUndefined();

    const audit = data.getRetryAuditStore();
    const retry = { actor: "test", action: "triggered" as const };
    audit.record({ ...retry, runId: first.id, createdAt: Date.now() - 1000 });
    const rerun = add({ ...automation, origin: "manual", taskKey: "nightly-3" });
    expect(detail()).toMatchObject({ id: rerun.id, count: 1 });

    audit.record({ ...retry, runId: rerun.id });
    const second = add({ ...automation, origin: "manual", taskKey: "nightly-4" });
    expect(detail()).toMatchObject({ id: second.id, count: 2 });
    audit.close();
  });

  test("matches bare and owner/name repos, but not another repo", () => {
    const first = add({ taskKey: "PRD-214", repo: "web" });
    const same = add({ taskKey: "PRD-214", repo: "acme/Web" });
    add({ taskKey: "PRD-214", repo: "acme/api" });
    expect(readNewerAttempt(path, first)).toMatchObject({ id: same.id, count: 1 });
  });

  test("falls back to the PR number only when neither run has a task key", () => {
    const pr = { origin: "ci_fix" as const, repo: "acme/web", prNumber: 7 };
    const first = add(pr);
    const same = add({ ...pr, prUrl: "https://github.com/acme/web/pull/7" });
    add({ ...pr, prNumber: 8 });
    add({ ...pr, taskKey: "PRD-9" });
    expect(readNewerAttempt(path, first)).toMatchObject({
      id: same.id,
      prNumber: 7,
      prUrl: "https://github.com/acme/web/pull/7",
      count: 1,
    });
  });

  test("a run with neither key has no newer attempt", () => {
    const first = add({});
    add({});
    expect(readNewerAttempt(path, first)).toBeUndefined();
  });

  test("a missing database reads as none", () => {
    const run = add({ taskKey: "PRD-214" });
    expect(readNewerAttempt(join(dir, "missing.db"), run)).toBeUndefined();
  });

  test("the run detail response carries newerAttempt only when there is one", () => {
    const first = add({ taskKey: "PRD-214", repo: "acme/web" });
    const newest = add({ taskKey: "PRD-214", repo: "acme/web" });
    const data = new DashboardData({ dbPath: path, queueDbPath: path, workspaceDir: dir });
    const older = handleRunDetail(data, String(first.id)).body as { newerAttempt?: unknown };
    expect(older.newerAttempt).toMatchObject({ id: newest.id });
    const latest = handleRunDetail(data, String(newest.id)).body as object;
    expect(latest).not.toHaveProperty("newerAttempt");
  });
});
