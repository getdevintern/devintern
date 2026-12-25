import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { AutomationStateStore } from "../src/lib/automation/state";
import type { AutomationConfig } from "../src/lib/automation/config";

const AUTOMATION: AutomationConfig = {
  id: "cleanup",
  enabled: true,
  prompt: "clean up",
  interval: "15m",
  intervalMs: 900_000,
};

describe("AutomationStateStore", () => {
  const paths: string[] = [];
  afterEach(() => {
    for (const path of paths.splice(0)) {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    }
  });

  test("persists interval anchors and claims across restart", () => {
    const path = join(tmpdir(), `automation-${Date.now()}-${Math.random()}.db`);
    paths.push(path);
    const first = new AutomationStateStore(path);
    first.register(AUTOMATION, 1_000);
    expect(first.claim(AUTOMATION.id, "worker-a", 1_000, 901_000, 60_000)).toBe(true);
    first.close();

    const reopened = new AutomationStateStore(path);
    const state = reopened.get(AUTOMATION.id);
    expect(state?.lastScheduledAt).toBe(1_000);
    expect(state?.nextDueAt).toBe(901_000);
    expect(state?.leaseOwner).toBe("worker-a");
    reopened.close();
  });

  test("records how long a schedule is known and when it last started", () => {
    const path = join(tmpdir(), `automation-${Date.now()}-${Math.random()}.db`);
    paths.push(path);
    const store = new AutomationStateStore(path);
    const row = () => {
      const db = new Database(path, { readonly: true });
      try {
        return db.query("SELECT registered_at, last_started_at FROM automation_schedules").get();
      } finally {
        db.close();
      }
    };
    store.register(AUTOMATION, 1_000, AUTOMATION.id, 10);
    store.register(AUTOMATION, 1_000, AUTOMATION.id, 20);
    store.markStarted(AUTOMATION.id, 30);
    expect(row()).toEqual({ registered_at: 10, last_started_at: 30 });
    // A changed schedule is known from the change on.
    store.register({ ...AUTOMATION, interval: "30m" }, 2_000, AUTOMATION.id, 40);
    expect(row()).toEqual({ registered_at: 40, last_started_at: 30 });
    store.close();
    // Best-effort: a closed store must not break the run it reports on.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    expect(() => store.markStarted(AUTOMATION.id, 50)).not.toThrow();
    warn.mockRestore();
  });

  test("dates a schedule from before the columns by its last occurrence", () => {
    const path = join(tmpdir(), `automation-${Date.now()}-${Math.random()}.db`);
    paths.push(path);
    const old = new Database(path);
    old.run(`CREATE TABLE automation_schedules (automation_id TEXT PRIMARY KEY,
      schedule_spec TEXT NOT NULL, next_due_at INTEGER NOT NULL, last_scheduled_at INTEGER,
      lease_owner TEXT, lease_expires_at INTEGER, heartbeat_at INTEGER)`);
    old.run(`INSERT INTO automation_schedules (automation_id, schedule_spec, next_due_at,
      last_scheduled_at) VALUES ('cleanup', 'interval:15m', 9000, 500)`);
    old.close();
    const store = new AutomationStateStore(path);
    store.register(AUTOMATION, 9_000, AUTOMATION.id, 700);
    store.close();
    const db = new Database(path, { readonly: true });
    expect(db.query("SELECT registered_at FROM automation_schedules").get()).toEqual({
      registered_at: 500,
    });
    db.close();
  });

  test("prevents overlap, advances skipped occurrence, and recovers stale leases", () => {
    const path = join(tmpdir(), `automation-${Date.now()}-${Math.random()}.db`);
    paths.push(path);
    const store = new AutomationStateStore(path);
    store.register(AUTOMATION, 100);
    expect(store.claim(AUTOMATION.id, "worker-a", 100, 200, 500)).toBe(true);
    expect(store.claim(AUTOMATION.id, "worker-b", 200, 300, 50)).toBe(false);
    expect(store.skipOverlap(AUTOMATION.id, 200, 300)).toBe(true);
    expect(store.claim(AUTOMATION.id, "worker-b", 600, 700, 50)).toBe(true);
    expect(store.get(AUTOMATION.id)?.leaseOwner).toBe("worker-b");
    store.close();
  });

  test("derives and persists per-source read health across restarts", () => {
    const path = join(tmpdir(), `automation-${Date.now()}-${Math.random()}.db`);
    paths.push(path);
    const first = new AutomationStateStore(path);
    first.recordSourceStatus({
      provider: "sentry",
      sourceId: "api",
      status: "unreadable",
      checkedAt: 100,
      message: "connection reset",
    });
    first.recordSourceStatus({
      provider: "sentry",
      sourceId: "api",
      status: "rate-limited",
      checkedAt: 200,
      retryAfterMs: 30_000,
    });
    const rateLimited = first.getSourceStatus("sentry", "api");
    expect(rateLimited?.status).toBe("rate-limited");
    expect(rateLimited?.consecutiveFailures).toBe(2);
    expect(rateLimited?.message).toBeUndefined();
    expect(rateLimited?.retryAfterAt).toBe(30_200);
    first.recordSourceStatus({ provider: "sentry", sourceId: "api", status: "ok", checkedAt: 300 });
    first.close();

    const reopened = new AutomationStateStore(path);
    const recovered = reopened.getSourceStatus("sentry", "api");
    expect(recovered?.sourceId).toBe("api");
    expect(recovered?.provider).toBe("sentry");
    expect(recovered?.status).toBe("ok");
    expect(recovered?.checkedAt).toBe(300);
    expect(recovered?.lastSuccessAt).toBe(300);
    expect(recovered?.consecutiveFailures).toBe(0);
    expect(recovered?.message).toBeUndefined();
    expect(recovered?.retryAfterAt).toBeUndefined();
    reopened.close();
  });

  test("keeps provider-scoped source health independent", () => {
    const path = join(tmpdir(), `automation-${Date.now()}-${Math.random()}.db`);
    paths.push(path);
    const store = new AutomationStateStore(path);
    store.recordSourceStatus({
      provider: "sentry",
      sourceId: "primary",
      status: "ok",
      checkedAt: 1,
    });
    store.recordSourceStatus({
      provider: "datadog",
      sourceId: "primary",
      status: "auth-failed",
      checkedAt: 2,
      message: "bad key",
    });
    expect(store.getSourceStatus("sentry", "primary")?.status).toBe("ok");
    expect(store.getSourceStatus("datadog", "primary")?.status).toBe("auth-failed");
    expect(store.listSourceStatuses().map((entry) => entry.provider)).toEqual([
      "datadog",
      "sentry",
    ]);
    store.close();
  });
});
