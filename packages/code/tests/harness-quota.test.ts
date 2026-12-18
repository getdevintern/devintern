import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { WebhookQueue } from "../src/lib/state/webhook-queue";
import {
  DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
  evaluateQuota,
  formatQuotaAssessmentSummary,
  parsePersistedQuotaSnapshot,
  quotaBlockedUntilMs,
  toHarnessQuotaStatus,
  toPersistedQuotaSnapshot,
} from "../src/lib/worker/harness-quota";
import type { PersistedQuotaSnapshot } from "../src/lib/worker/harness-quota";
import { buildUsageStatus } from "../src/lib/observability/usage-status";
import { buildHarnesses } from "../src/lib/observability/dashboard-overview";
import { renderStatus } from "../src/lib/worker/dashboard-read-render";
import {
  getWorkerFailover,
  resetWorkerFailover,
  startWorkerFailover,
  WorkerFailover,
} from "../src/lib/worker/failover";
import { runWithFailover } from "../src/lib/worker/failover-run";
import type { AgentQuotaSnapshot } from "@devintern/agent-harness";

import { reportHarnessQuota, trackHarnessQuota } from "../src/lib/worker/quota-report";
import { parseWorkspaceConfig } from "../src/lib/workspace/config";
import { workspaceConfigPath, workspaceDbPath } from "../src/lib/workspace/paths";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function record(
  windows: PersistedQuotaSnapshot["windows"],
  observedAtMs: number,
): PersistedQuotaSnapshot {
  return { observedAtMs, windows };
}

describe("quota snapshot evaluation", () => {
  const now = 1_800_000_000_000;

  test("blocks a harness within the reserve and reports the reset", () => {
    const snapshot = record(
      { five_hour: { utilization: 0.92, resetsAtMs: now + 2 * HOUR } },
      now - 60_000,
    );
    const assessment = evaluateQuota(snapshot, 10, now);
    expect(assessment?.blocked).toBe(true);
    expect(assessment?.blockedUntilMs).toBe(now + 2 * HOUR);
    expect(formatQuotaAssessmentSummary(assessment!)).toMatch(/^92% of 5h window, resets /);
  });

  test("0 disables the reserve while keeping the quota displayable", () => {
    const snapshot = record(
      { five_hour: { utilization: 1, resetsAtMs: now + HOUR } },
      now - 60_000,
    );
    expect(quotaBlockedUntilMs(snapshot, 0, now)).toBeNull();
    const status = toHarnessQuotaStatus(evaluateQuota(snapshot, 0, now)!);
    expect(status?.reserveReached).toBeUndefined();
    expect(status?.summary).toMatch(/^100% of 5h window/);
  });

  test("compares every window and waits for the latest offending reset", () => {
    const snapshot = record(
      {
        five_hour: { utilization: 0.92, resetsAtMs: now + 2 * HOUR },
        seven_day: { utilization: 0.95, resetsAtMs: now + 5 * DAY },
      },
      now - 60_000,
    );
    expect(quotaBlockedUntilMs(snapshot, 10, now)).toBe(now + 5 * DAY);

    const weeklyFine = record(
      {
        five_hour: { utilization: 0.92, resetsAtMs: now + 2 * HOUR },
        seven_day: { utilization: 0.4, resetsAtMs: now + 5 * DAY },
      },
      now - 60_000,
    );
    expect(quotaBlockedUntilMs(weeklyFine, 10, now)).toBe(now + 2 * HOUR);
  });

  test("a snapshot older than its window or past resetsAt is unknown", () => {
    const staleObserved = record(
      { five_hour: { utilization: 0.95, resetsAtMs: now + 2 * HOUR } },
      now - 5 * HOUR - 1,
    );
    expect(quotaBlockedUntilMs(staleObserved, 10, now)).toBeNull();
    expect(toHarnessQuotaStatus(evaluateQuota(staleObserved, 10, now)!)).toBeUndefined();

    const pastReset = record(
      { five_hour: { utilization: 0.95, resetsAtMs: now - 1 } },
      now - 60_000,
    );
    expect(quotaBlockedUntilMs(pastReset, 10, now)).toBeNull();
    expect(evaluateQuota(pastReset, 10, now)?.fresh).toEqual([]);
  });

  test("a rejected status blocks even without a utilization value", () => {
    const snapshot = record(
      { five_hour: { status: "rejected", resetsAtMs: now + HOUR } },
      now - 60_000,
    );
    expect(quotaBlockedUntilMs(snapshot, 10, now)).toBe(now + HOUR);
  });

  test("a rejected status blocks even when utilization is below the reserve", () => {
    const snapshot = record(
      { five_hour: { utilization: 0.5, status: "rejected", resetsAtMs: now + HOUR } },
      now - 60_000,
    );
    expect(quotaBlockedUntilMs(snapshot, 10, now)).toBe(now + HOUR);
    expect(quotaBlockedUntilMs(snapshot, 0, now)).toBeNull();
  });

  test("parses persisted snapshots and rejects malformed shapes", () => {
    const parsed = parsePersistedQuotaSnapshot({
      observedAtMs: now,
      windows: { five_hour: { utilization: 0.5, resetsAtMs: now + HOUR, ignored: true } },
    });
    expect(parsed).toEqual({
      observedAtMs: now,
      windows: { five_hour: { utilization: 0.5, resetsAtMs: now + HOUR } },
    });
    expect(parsePersistedQuotaSnapshot({ windows: {} })).toBeUndefined();
    expect(parsePersistedQuotaSnapshot(null)).toBeUndefined();
  });
});

describe("harness_quota_reserve_percent config", () => {
  function config(extra = ""): string {
    return `
[defaults]
tracker = "jira"
${extra}
[[repos]]
name = "backend"
remote = "git@github.com:acme/backend.git"
`;
  }

  test("defaults to 10 and accepts 0 to disable", () => {
    expect(parseWorkspaceConfig(config()).defaults.harnessQuotaReservePercent).toBe(
      DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
    );
    expect(
      parseWorkspaceConfig(config("harness_quota_reserve_percent = 0")).defaults
        .harnessQuotaReservePercent,
    ).toBe(0);
    expect(
      parseWorkspaceConfig(config("harness_quota_reserve_percent = 25")).defaults
        .harnessQuotaReservePercent,
    ).toBe(25);
  });

  test("rejects values outside 0-100 or non-integers", () => {
    for (const bad of ["101", "-1", '"ten"', "2.5"]) {
      expect(() => parseWorkspaceConfig(config(`harness_quota_reserve_percent = ${bad}`))).toThrow(
        "[defaults].harness_quota_reserve_percent must be an integer between 0 and 100.",
      );
    }
  });
});

describe("persisted quota snapshots", () => {
  test("WebhookQueue stores the latest snapshot per harness and skips corrupt rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-queue-"));
    const dbPath = join(dir, "queue.db");
    const queue = new WebhookQueue({ dbPath });
    try {
      const snapshot = toPersistedQuotaSnapshot(
        { windows: { five_hour: { utilization: 0.92, resetsAtMs: Date.now() + HOUR } } },
        1_000,
      );
      queue.setQuotaSnapshot("claude-code", snapshot);
      expect(queue.getAllQuotaSnapshots()).toEqual({ "claude-code": snapshot });
      expect(queue.getQuotaSnapshot("claude-code")).toEqual(snapshot);

      const older = toPersistedQuotaSnapshot(
        { windows: { five_hour: { utilization: 0.5, resetsAtMs: Date.now() + HOUR } } },
        999,
      );
      queue.setQuotaSnapshot("claude-code", older);
      expect(queue.getQuotaSnapshot("claude-code")).toEqual(snapshot);

      const raw = new (require("bun:sqlite").Database)(dbPath);
      raw.run(`INSERT INTO webhook_meta (key, value) VALUES ('quota:broken', '{bad json')`);
      raw.close();
      expect(Object.keys(queue.getAllQuotaSnapshots())).toEqual(["claude-code"]);

      queue.setQuotaSnapshot("claude-code", null);
      expect(queue.getAllQuotaSnapshots()).toEqual({});
    } finally {
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a child's older quota report does not overwrite a newer persisted snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-stale-child-"));
    const dbPath = join(dir, "queue.db");
    const savedDb = process.env.WEBHOOK_QUEUE_DB;
    const now = 1_800_000_000_000;
    resetWorkerFailover();
    process.env.WEBHOOK_QUEUE_DB = dbPath;
    const queue = new WebhookQueue({ dbPath });
    try {
      reportHarnessQuota(
        { name: "claude-code" },
        {
          observedAtMs: now,
          windows: { five_hour: { utilization: 0.95, resetsAtMs: now + HOUR } },
        },
      );
      reportHarnessQuota(
        { name: "claude-code" },
        {
          observedAtMs: now - 60_000,
          windows: { five_hour: { utilization: 0.5, resetsAtMs: now + HOUR } },
        },
      );
      expect(queue.getQuotaSnapshot("claude-code")).toMatchObject({
        observedAtMs: now,
        windows: { five_hour: { utilization: 0.95 } },
      });
    } finally {
      queue.close();
      resetWorkerFailover();
      if (savedDb === undefined) delete process.env.WEBHOOK_QUEUE_DB;
      else process.env.WEBHOOK_QUEUE_DB = savedDb;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a snapshot persisted before a restart keeps new runs off the harness", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-restore-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    const now = Date.now();
    try {
      queue.setQuotaSnapshot(
        "claude-code",
        toPersistedQuotaSnapshot(
          { windows: { five_hour: { utilization: 0.92, resetsAtMs: now + HOUR } } },
          now,
        ),
      );
      const failover = new WorkerFailover({
        queue,
        checkInstalled: false,
        raw: "claude-code,codex",
        log: () => {},
        now: () => now,
      });
      try {
        expect(failover.activeName).toBe("codex");
        expect(failover.limitedUntil("claude-code")).toBe(now + HOUR);
      } finally {
        failover.stop();
      }
    } finally {
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("quota-aware routing", () => {
  afterEach(() => {
    resetWorkerFailover();
  });

  test("routes a new run to the fallback when the primary is within reserve", async () => {
    const now = Date.now();
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
    });
    try {
      failover.recordQuota("claude-code", {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: now + HOUR } },
      });
      expect(failover.activeName).toBe("codex");
      const seen: string[] = [];
      expect(
        await runWithFailover(async (env) => {
          seen.push(env.AGENT_HARNESS ?? "");
          return 0;
        }),
      ).toBe("ok");
      expect(seen).toEqual(["codex"]);
    } finally {
      failover.stop();
    }
  });

  test("stale snapshots keep today's behavior", async () => {
    const now = Date.now();
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
      now: () => now,
    });
    try {
      failover.recordQuota(
        "claude-code",
        { windows: { five_hour: { utilization: 0.99, resetsAtMs: now + HOUR } } },
        now - 5 * HOUR - 1,
      );
      expect(failover.activeName).toBe("claude-code");
      const seen: string[] = [];
      await runWithFailover(async (env) => {
        seen.push(env.AGENT_HARNESS ?? "");
        return 0;
      });
      expect(seen).toEqual(["claude-code"]);
    } finally {
      failover.stop();
    }
  });

  test("a run already in progress is unaffected; the next run goes to the fallback", async () => {
    const now = Date.now();
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
    });
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slowHarnesses: string[] = [];
      const slow = runWithFailover(async (env) => {
        slowHarnesses.push(env.AGENT_HARNESS ?? "");
        await gate;
        return 0;
      });
      failover.recordQuota("claude-code", {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: now + HOUR } },
      });
      release();
      expect(await slow).toBe("ok");
      expect(slowHarnesses).toEqual(["claude-code"]);

      const nextHarnesses: string[] = [];
      await runWithFailover(async (env) => {
        nextHarnesses.push(env.AGENT_HARNESS ?? "");
        return 0;
      });
      expect(nextHarnesses).toEqual(["codex"]);
    } finally {
      failover.stop();
    }
  });

  test("wait mode keeps a fresh task on its quota-held preferred harness", async () => {
    const clock = { now: 1_800_000_000_000 };
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
      now: () => clock.now,
    });
    try {
      failover.recordQuota("claude-code", {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: clock.now + HOUR } },
      });
      const spawned: string[] = [];
      const waits: string[] = [];
      const spawnOnce = async (env: Record<string, string | undefined>) => {
        spawned.push(env.AGENT_HARNESS ?? "");
        return 0;
      };
      const wait = { usageLimitWait: { onWait: (harness: string) => waits.push(harness) } };
      expect(await runWithFailover(spawnOnce, {}, wait)).toBe("deferred");
      expect(spawned).toEqual([]);
      expect(waits).toEqual(["claude-code"]);

      clock.now += HOUR + 1;
      expect(await runWithFailover(spawnOnce, {}, wait)).toBe("ok");
      expect(spawned).toEqual(["claude-code"]);
    } finally {
      failover.stop();
    }
  });

  test("wait mode holds a waiting task for its quota-held harness until reset", async () => {
    const clock = { now: 1_800_000_000_000 };
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
      now: () => clock.now,
    });
    try {
      failover.recordQuota("claude-code", {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: clock.now + HOUR } },
      });
      const spawned: string[] = [];
      const spawnOnce = async (env: Record<string, string | undefined>) => {
        spawned.push(env.AGENT_HARNESS ?? "");
        return 0;
      };
      const wait = { usageLimitWait: { harness: "claude-code", onWait: () => {} } };
      expect(await runWithFailover(spawnOnce, {}, wait)).toBe("deferred");
      expect(spawned).toEqual([]);

      clock.now += HOUR + 1;
      expect(await runWithFailover(spawnOnce, {}, wait)).toBe("ok");
      expect(spawned).toEqual(["claude-code"]);
    } finally {
      failover.stop();
    }
  });

  test("a running failover picks up a snapshot another process wrote before routing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-child-"));
    const dbPath = join(dir, "queue.db");
    const queue = new WebhookQueue({ dbPath });
    const now = Date.now();
    try {
      const failover = await startWorkerFailover({
        queue,
        checkInstalled: false,
        sandboxName: "none",
        raw: "claude-code,codex",
        log: () => {},
      });
      try {
        const child = new WebhookQueue({ dbPath });
        try {
          child.setQuotaSnapshot(
            "claude-code",
            toPersistedQuotaSnapshot(
              { windows: { five_hour: { utilization: 0.92, resetsAtMs: now + HOUR } } },
              now,
            ),
          );
        } finally {
          child.close();
        }
        const seen: string[] = [];
        await runWithFailover(async (env) => {
          seen.push(env.AGENT_HARNESS ?? "");
          return 0;
        });
        expect(seen).toEqual(["codex"]);
        expect(failover.activeName).toBe("codex");
      } finally {
        failover.stop();
      }
    } finally {
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a worker child's quota report in the shared queue is picked up before routing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-live-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    const savedDb = process.env.WEBHOOK_QUEUE_DB;
    const now = Date.now();
    try {
      process.env.WEBHOOK_QUEUE_DB = join(dir, "queue.db");
      const failover = await startWorkerFailover({
        queue,
        checkInstalled: false,
        sandboxName: "none",
        raw: "claude-code,codex",
        log: () => {},
      });
      // No in-process failover in the child: persist straight to the queue.
      const current = getWorkerFailover();
      expect(current).toBe(failover);
      current?.stop();
      resetWorkerFailover();
      reportHarnessQuota(
        { name: "claude-code" },
        { windows: { five_hour: { utilization: 0.92, resetsAtMs: now + HOUR } } },
      );
      const restarted = await startWorkerFailover({
        queue,
        checkInstalled: false,
        sandboxName: "none",
        raw: "claude-code,codex",
        log: () => {},
      });
      expect(restarted.activeName).toBe("codex");
    } finally {
      resetWorkerFailover();
      queue.close();
      if (savedDb === undefined) delete process.env.WEBHOOK_QUEUE_DB;
      else process.env.WEBHOOK_QUEUE_DB = savedDb;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a later-closing run's older observation does not clear a newer quota hold", async () => {
    const clock = { now: 1_800_000_000_000 };
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
      now: () => clock.now,
    });
    try {
      const newer: AgentQuotaSnapshot = {
        observedAtMs: clock.now,
        windows: { five_hour: { utilization: 0.95, resetsAtMs: clock.now + HOUR } },
      };
      const older: AgentQuotaSnapshot = {
        observedAtMs: clock.now - 60_000,
        windows: { five_hour: { utilization: 0.5, resetsAtMs: clock.now + HOUR } },
      };
      let current = newer;
      const run = {
        onQuota: (listener: (snapshot: AgentQuotaSnapshot) => void) => {
          listener(current);
          return () => {};
        },
        quota: () => current,
      };
      const stop = trackHarnessQuota({ name: "claude-code" }, run);
      current = older;
      stop();
      expect(failover.activeName).toBe("codex");
      expect(failover.limitedUntil("claude-code")).toBe(clock.now + HOUR);
    } finally {
      failover.stop();
    }
  });

  test("a newer snapshot below the reserve resumes a paused chain", async () => {
    const clock = { now: 1_800_000_000_000 };
    let pauses = 0;
    let resumes = 0;
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      onPause: () => {
        pauses += 1;
      },
      onResume: () => {
        resumes += 1;
      },
      log: () => {},
      now: () => clock.now,
    });
    try {
      const blocked = {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: clock.now + HOUR } },
      };
      failover.recordQuota("claude-code", blocked, clock.now);
      failover.recordQuota("codex", blocked, clock.now);
      expect(pauses).toBe(1);

      failover.recordQuota(
        "claude-code",
        { windows: { five_hour: { utilization: 0.5, resetsAtMs: clock.now + HOUR } } },
        clock.now + 1_000,
      );
      expect(resumes).toBe(1);
      expect(failover.activeName).toBe("claude-code");
    } finally {
      failover.stop();
    }
  });

  test("a quota persistence failure does not escape reportHarnessQuota", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-busy-"));
    const dbPath = join(dir, "queue.db");
    const queue = new WebhookQueue({ dbPath });
    const now = Date.now();
    const failover = await startWorkerFailover({
      queue,
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
    });
    try {
      queue.setQuotaSnapshot = () => {
        throw new Error("SQLITE_BUSY");
      };
      expect(() =>
        reportHarnessQuota(
          { name: "claude-code" },
          { windows: { five_hour: { utilization: 0.92, resetsAtMs: now + HOUR } } },
          now,
        ),
      ).not.toThrow();
    } finally {
      failover.stop();
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a live reserve change re-selects and pauses/resumes from cached snapshots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quota-live-reserve-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    let reserve = 0;
    let resumes = 0;
    const pauses: unknown[] = [];
    const now = Date.now();
    const failover = await startWorkerFailover({
      queue,
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      quotaReservePercent: () => reserve,
      onPause: (info) => pauses.push(info),
      onResume: () => {
        resumes += 1;
      },
      log: () => {},
    });
    try {
      failover.recordQuota("claude-code", {
        windows: { five_hour: { utilization: 0.92, resetsAtMs: now + HOUR } },
      });
      failover.recordQuota("codex", {
        windows: { five_hour: { utilization: 0.5, resetsAtMs: now + HOUR } },
      });
      expect(failover.activeName).toBe("claude-code");

      reserve = 10;
      failover.refreshQuotas();
      expect(failover.activeName).toBe("codex");
      expect(pauses).toHaveLength(0);

      reserve = 60;
      failover.refreshQuotas();
      expect(pauses).toHaveLength(1);
      expect(failover.allExhausted()).toBe(true);

      reserve = 0;
      failover.refreshQuotas();
      expect(resumes).toBe(1);
      expect(failover.allExhausted()).toBe(false);
    } finally {
      failover.stop();
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("quota in usage status and dashboard", () => {
  let workspaceDir: string;
  let dbPath: string;
  let now: number;

  beforeEach(() => {
    resetWorkerFailover();
    workspaceDir = mkdtempSync(join(tmpdir(), "quota-status-"));
    dbPath = workspaceDbPath(workspaceDir);
    mkdirSync(join(workspaceDir, "state"), { recursive: true });
    writeFileSync(
      workspaceConfigPath(workspaceDir),
      `[defaults]\ntracker = "markdown"\n\n[[repos]]\nname = "backend"\nremote = "git@github.com:acme/backend.git"\n`,
    );
    writeFileSync(join(workspaceDir, ".env"), "AGENT_HARNESS=claude-code,codex\n");
    now = Date.now();
  });

  afterEach(() => {
    resetWorkerFailover();
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  function seedQuota(harness: string, utilization: number, resetsAtMs: number): void {
    const queue = new WebhookQueue({ dbPath });
    try {
      queue.setQuotaSnapshot(
        harness,
        toPersistedQuotaSnapshot(
          { windows: { five_hour: { utilization, resetsAtMs } } },
          now - 60_000,
        ),
      );
    } finally {
      queue.close();
    }
  }

  test("usage status and worker status show the quota and hold", () => {
    seedQuota("claude-code", 0.92, now + 2 * HOUR);
    const status = buildUsageStatus(workspaceDir, dbPath, now);
    const entry = status.harnesses.find((harness) => harness.name === "claude-code");
    expect(entry?.limited).toBe(true);
    expect(entry?.limitedUntil).toBe(new Date(now + 2 * HOUR).toISOString());
    expect(entry?.quota?.reserveReached).toBe(true);
    expect(entry?.quota?.summary).toMatch(/^92% of 5h window, resets /);
    expect(entry?.quota?.windows[0]).toMatchObject({
      window: "five_hour",
      label: "5h",
      usedPercent: 92,
    });

    const rendered = renderStatus({
      worker: { status: "stopped" },
      queue: {
        pending: 0,
        processing: 0,
        failed: 0,
        injected: { pending: 0, running: 0 },
        retries: { pending: 0, running: 0 },
      },
      agentPrs: { open: 0, closed: 0 },
      cursors: [],
      dbPath,
      dbMissing: false,
      usage: status,
    } as unknown as Parameters<typeof renderStatus>[0]);
    expect(rendered).toContain(`Harness:    claude-code: ${entry?.quota?.summary}`);
  });

  test("an unconfirmed short window rechecks at the short-window end despite a later quota hold", () => {
    const shortUntil = now + 10 * 60_000;
    const quotaReset = now + 2 * HOUR;
    seedQuota("claude-code", 0.92, quotaReset);
    const queue = new WebhookQueue({ dbPath });
    try {
      queue.setRateLimit("claude-code", shortUntil);
      queue.setUsageLimitState("claude-code", {
        source: "text",
        confirmed: false,
        unconfirmedUntilMs: shortUntil,
      });
    } finally {
      queue.close();
    }

    const status = buildUsageStatus(workspaceDir, dbPath, now);
    const entry = status.harnesses.find((harness) => harness.name === "claude-code");
    expect(entry?.limited).toBe(true);
    expect(entry?.limitedUntil).toBe(new Date(quotaReset).toISOString());
    expect(entry?.unconfirmed).toBe(true);
    expect(entry?.recheckAt).toBe(new Date(shortUntil).toISOString());
  });

  test("dashboard overview marks the quota-held harness limited and picks the fallback", () => {
    const harnesses = buildHarnesses(
      ["claude-code", "codex"],
      {
        rateLimits: {},
        activeHarness: null,
        lastLimits: {},
        quotas: {
          "claude-code": record(
            { five_hour: { utilization: 0.92, resetsAtMs: now + 2 * HOUR } },
            now - 60_000,
          ),
        },
      },
      now,
      "workspace_env",
    );
    expect(harnesses.active).toBe("codex");
    expect(harnesses.allExhausted).toBe(false);
    expect(harnesses.entries[0]?.state).toBe("limited");
    expect(harnesses.entries[0]?.quota?.summary).toMatch(/^92% of 5h window, resets /);
  });

  test("the configured reserve applies to dashboard routing too", () => {
    const state = {
      rateLimits: {},
      activeHarness: null,
      lastLimits: {},
      quotas: {
        "claude-code": record(
          { five_hour: { utilization: 0.92, resetsAtMs: now + 2 * HOUR } },
          now - 60_000,
        ),
      },
    };
    const disabled = buildHarnesses(
      ["claude-code", "codex"],
      { ...state, quotaReservePercent: 0 },
      now,
      "workspace_env",
    );
    expect(disabled.active).toBe("claude-code");
    expect(disabled.entries[0]?.state).toBe("healthy");
  });

  test("every harness quota-held is exhausted until the earliest reset", () => {
    const harnesses = buildHarnesses(
      ["claude-code", "codex"],
      {
        rateLimits: {},
        activeHarness: null,
        lastLimits: {},
        quotas: {
          "claude-code": record(
            { five_hour: { utilization: 0.92, resetsAtMs: now + 4 * HOUR } },
            now - 60_000,
          ),
          codex: record(
            { five_hour: { utilization: 0.95, resetsAtMs: now + 2 * HOUR } },
            now - 60_000,
          ),
        },
      },
      now,
      "workspace_env",
    );
    expect(harnesses.allExhausted).toBe(true);
    expect(harnesses.resumesAt).toBe(now + 2 * HOUR);
  });
});
