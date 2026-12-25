import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { UsageLimitError } from "@devintern/agent-harness";

import { WebhookQueue } from "../src/lib/state/webhook-queue";
import {
  getWorkerFailover,
  WorkerFailover,
  resetWorkerFailover,
  runHarnessForRecording,
  startWorkerFailover,
} from "../src/lib/worker/failover";
import { harnessBlockedReason, harnessChainBlockedUntil } from "../src/lib/worker/harness-block";
import { cliResultToTaskResult, runWithFailover } from "../src/lib/worker/failover-run";
import {
  AUTOMATION_ACCESS_EXIT_CODE,
  HARNESS_UNAVAILABLE_EXIT_CODE,
  readUsageLimitHint,
  TASK_SKIP_EXIT_CODE,
  USAGE_LIMIT_EXIT_CODE,
  USAGE_LIMIT_FILE_ENV,
  writeUsageLimitHint,
  WORKTREE_BUSY_EXIT_CODE,
} from "../src/lib/worker/usage-limit-protocol";

afterEach(() => {
  resetWorkerFailover();
});

describe("runWithFailover", () => {
  test("defers an access-denied child without trying another harness", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });
    let calls = 0;
    const result = await runWithFailover(async () => {
      calls++;
      return AUTOMATION_ACCESS_EXIT_CODE;
    });
    expect(result).toBe("deferred");
    expect(calls).toBe(1);
  });

  test("without a worker controller, a usage-limit exit is a plain failure", async () => {
    const result = await runWithFailover(async () => USAGE_LIMIT_EXIT_CODE);
    expect(result).toBe("failed");
  });

  test("records a limit a child hit after its agent finished, without re-running it", async () => {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    const seen: string[] = [];
    const result = await runWithFailover(async (env) => {
      seen.push(env.AGENT_HARNESS ?? "");
      writeFileSync(env[USAGE_LIMIT_FILE_ENV]!, JSON.stringify({ untilMs: Date.now() + 60_000 }));
      return 0;
    });

    expect(result).toBe("ok");
    expect(seen).toEqual(["codex"]);
    expect(failover.limitedUntil("codex")).toBeGreaterThan(Date.now());
    expect(failover.activeName).toBe("grok");
  });

  test("a pinned child's limit after its agent finished is recorded too", async () => {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    const result = await runWithFailover(
      async (env) => {
        writeFileSync(env[USAGE_LIMIT_FILE_ENV]!, JSON.stringify({ untilMs: Date.now() + 60_000 }));
        return 0;
      },
      {},
      { harnessPin: "grok" },
    );

    expect(result).toBe("ok");
    expect(failover.limitedUntil("grok")).toBeGreaterThan(Date.now());
    expect(failover.activeName).toBe("codex");
  });

  test("retries the same spawn on the next harness after exit 75", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    const seen: string[] = [];
    const result = await runWithFailover(async (env) => {
      seen.push(env.AGENT_HARNESS ?? "");
      if (seen.length === 1) {
        writeFileSync(
          env[USAGE_LIMIT_FILE_ENV]!,
          JSON.stringify({ untilMs: Date.now() + 60_000, resetsAt: "4:27 PM" }),
        );
        return USAGE_LIMIT_EXIT_CODE;
      }
      return 0;
    });

    expect(result).toBe("ok");
    expect(seen).toEqual(["codex", "grok"]);
  });

  test("a limit from a run that started before another run failed over stays on its harness", async () => {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    // Two concurrent task runs both start on codex.
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const slowSeen: string[] = [];
    const slow = runWithFailover(async (env) => {
      slowSeen.push(env.AGENT_HARNESS ?? "");
      if (slowSeen.length === 1) {
        await slowGate;
        writeFileSync(env[USAGE_LIMIT_FILE_ENV]!, JSON.stringify({ untilMs: Date.now() + 60_000 }));
        return USAGE_LIMIT_EXIT_CODE;
      }
      return 0;
    });

    const fastSeen: string[] = [];
    const fast = await runWithFailover(async (env) => {
      fastSeen.push(env.AGENT_HARNESS ?? "");
      if (fastSeen.length === 1) {
        writeFileSync(env[USAGE_LIMIT_FILE_ENV]!, JSON.stringify({ untilMs: Date.now() + 60_000 }));
        return USAGE_LIMIT_EXIT_CODE;
      }
      return 0;
    });
    expect(fast).toBe("ok");
    expect(fastSeen).toEqual(["codex", "grok"]);

    // The slow codex run now reports the same codex limit; grok must stay open.
    releaseSlow();
    expect(await slow).toBe("ok");
    expect(slowSeen).toEqual(["codex", "grok"]);
    expect(failover.activeName).toBe("grok");
    expect(failover.manager.isLimited("grok")).toBe(false);
    expect(failover.allLimited()).toBe(false);
  });

  test("returns deferred when every harness in the chain is limited", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    const result = await runWithFailover(async (env) => {
      writeFileSync(env[USAGE_LIMIT_FILE_ENV]!, JSON.stringify({ untilMs: Date.now() + 60_000 }));
      return USAGE_LIMIT_EXIT_CODE;
    });

    expect(result).toBe("deferred");
  });

  test("tries the next entry when a harness cannot start", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    const seen: string[] = [];
    const result = await runWithFailover(async (env) => {
      seen.push(env.AGENT_HARNESS ?? "");
      return seen.length === 1 ? HARNESS_UNAVAILABLE_EXIT_CODE : 0;
    });

    expect(result).toBe("ok");
    expect(seen).toEqual(["codex", "grok"]);
  });

  test("defers without burning an attempt when no harness can start", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    const seen: string[] = [];
    const result = await runWithFailover(async (env) => {
      seen.push(env.AGENT_HARNESS ?? "");
      return HARNESS_UNAVAILABLE_EXIT_CODE;
    });

    expect(result).toBe("deferred");
    expect(seen).toEqual(["codex", "grok"]);
  });

  test("pins AGENT_HARNESS to the active entry on the first attempt", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok,cursor",
      log: () => {},
    });

    const result = await runWithFailover(async (env) => {
      expect(env.AGENT_HARNESS).toBe("codex");
      expect(env.DEVINTERN_HARNESS_CHAIN).toBe("codex,grok,cursor");
      expect(env.DEVINTERN_WORKER_CHILD).toBe("1");
      return 0;
    });
    expect(result).toBe("ok");
  });

  test("reports a retry-gate skip without trying another harness", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });

    let calls = 0;
    const result = await runWithFailover(async () => {
      calls++;
      return TASK_SKIP_EXIT_CODE;
    });

    expect(result).toBe("skipped");
    expect(calls).toBe(1);
  });

  test("without a worker controller, exit 3 is still a skip", async () => {
    const result = await runWithFailover(async () => TASK_SKIP_EXIT_CODE);
    expect(result).toBe("skipped");
  });

  test("defers a busy-worktree exit without trying another harness", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });
    let calls = 0;
    const result = await runWithFailover(async () => {
      calls++;
      return WORKTREE_BUSY_EXIT_CODE;
    });
    expect(result).toBe("deferred");
    expect(calls).toBe(1);
  });

  test("defers a busy-worktree exit without a controller or with a pinned harness", async () => {
    expect(await runWithFailover(async () => WORKTREE_BUSY_EXIT_CODE)).toBe("deferred");
    expect(
      await runWithFailover(async () => WORKTREE_BUSY_EXIT_CODE, process.env, {
        harnessPin: "codex",
      }),
    ).toBe("deferred");
  });
});

describe("runWithFailover harness pin usage limits", () => {
  afterEach(() => resetWorkerFailover());

  test("records the pinned harness's reset time without re-spawning or switching", async () => {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex,grok",
      log: () => {},
    });
    const untilMs = Date.now() + 2 * 3_600_000;
    const envs: Array<Record<string, string | undefined>> = [];
    const result = await runWithFailover(
      async (env) => {
        envs.push(env);
        writeFileSync(
          env[USAGE_LIMIT_FILE_ENV] as string,
          JSON.stringify({ untilMs, source: "event" }),
        );
        return USAGE_LIMIT_EXIT_CODE;
      },
      { ...process.env },
      { harnessPin: "claude-code" },
    );
    expect(result).toBe("deferred");
    expect(envs).toHaveLength(1);
    expect(envs[0]?.AGENT_HARNESS).toBe("claude-code");
    expect(failover.limitedUntil("claude-code")).toBe(untilMs);
    expect(failover.activeName).toBe("codex");
    // A window outside the chain does not make the chain look blocked.
    expect(failover.allLimited()).toBe(false);
    expect(harnessChainBlockedUntil(failover)).toBeUndefined();
  });

  test("escalates the unknown-reset cooldown across pinned limits", async () => {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex",
      log: () => {},
    });
    const before = Date.now();
    failover.recordLimit("claude-code", { source: "event" });
    expect(failover.limitedUntil("claude-code")).toBeGreaterThanOrEqual(before + 3_600_000);
    failover.recordLimit("claude-code", { source: "event" });
    expect(failover.limitedUntil("claude-code")).toBeGreaterThanOrEqual(before + 2 * 3_600_000);
    expect(failover.activeName).toBe("codex");
  });

  test("chain resume time ignores windows recorded for harnesses outside the chain", async () => {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex",
      log: () => {},
    });
    const now = Date.now();
    failover.recordLimit("claude-code", { untilMs: now + 60_000, source: "event" });
    failover.reportFromHint({ untilMs: now + 3_600_000, source: "event" }, "codex");
    expect(harnessChainBlockedUntil(failover, now)).toBe(now + 3_600_000);
  });

  test("exhausted pause reports the chain window, not an earlier out-of-chain one", async () => {
    const pauses: { untilMs: number }[] = [];
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "codex",
      log: () => {},
      onPause: (info) => pauses.push(info),
    });
    try {
      const now = Date.now();
      failover.recordLimit("claude-code", { untilMs: now + 60_000, source: "event" });
      const outcome = failover.reportFromHint(
        { untilMs: now + 3_600_000, source: "event" },
        "codex",
      );
      expect(outcome).toEqual({ kind: "exhausted", untilMs: now + 3_600_000 });
      expect(pauses.map((p) => p.untilMs)).toEqual([now + 3_600_000]);
    } finally {
      failover.stop();
    }
  });
});

describe("runHarnessForRecording", () => {
  test("uses the active failover entry instead of the configured primary", async () => {
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
    });
    failover.reportFromHint({ untilMs: Date.now() + 60_000 }, "claude-code");
    expect(failover.activeName).toBe("codex");
    expect(runHarnessForRecording()).toBe("codex");
  });

  test("prefers the harness a job pinned", async () => {
    await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,codex",
      log: () => {},
    });
    expect(runHarnessForRecording("grok")).toBe("grok");
  });
});

describe("cliResultToTaskResult", () => {
  test("maps ok, deferred, skipped, and failure distinctly", () => {
    expect(cliResultToTaskResult("ok")).toBe(true);
    expect(cliResultToTaskResult("deferred")).toBe("deferred");
    expect(cliResultToTaskResult("skipped")).toBe("skipped");
    expect(cliResultToTaskResult("failed")).toBe(false);
  });
});

describe("worker startup model diagnostics", () => {
  test("lists the effective model per chain entry and marks fallbacks without one", async () => {
    const originalModel = process.env.AGENT_MODEL;
    const originalGrokModel = process.env.GROK_MODEL;
    const lines: string[] = [];
    try {
      process.env.AGENT_MODEL = "opencode-go/deepseek-v4.1-flash";
      delete process.env.GROK_MODEL;
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode,grok",
        log: (message) => lines.push(message),
      });
    } finally {
      if (originalModel === undefined) delete process.env.AGENT_MODEL;
      else process.env.AGENT_MODEL = originalModel;
      if (originalGrokModel === undefined) delete process.env.GROK_MODEL;
      else process.env.GROK_MODEL = originalGrokModel;
    }

    expect(lines).toContain("   Models: opencode: opencode-go/deepseek-v4.1-flash | grok: default");
  });
});

describe("worker startup with a stale persisted active harness", () => {
  test("the selected fallback is persisted so the next start does not re-warn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-stale-active-"));
    const dbPath = join(dir, "queue.db");
    const seed = new WebhookQueue({ dbPath });
    seed.setActiveHarness("codex");
    seed.close();

    const originalWarn = console.warn;
    const warnings: string[] = [];
    try {
      console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
      const firstQueue = new WebhookQueue({ dbPath });
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode,grok,cursor",
        queue: firstQueue,
        log: () => {},
      });
      firstQueue.close();
      expect(warnings.filter((line) => line.includes("Persisted active harness"))).toHaveLength(1);

      const reopened = new WebhookQueue({ dbPath });
      expect(reopened.getActiveHarness()).toBe("opencode");

      const secondWarnings: string[] = [];
      console.warn = (...args: unknown[]) => secondWarnings.push(args.join(" "));
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode,grok,cursor",
        queue: reopened,
        log: () => {},
      });
      reopened.close();
      expect(secondWarnings.filter((line) => line.includes("Persisted active harness"))).toEqual(
        [],
      );
    } finally {
      console.warn = originalWarn;
      resetWorkerFailover();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worker startup with corrupt persisted meta", () => {
  test("starts on the primary harness instead of throwing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-corrupt-meta-"));
    const dbPath = join(dir, "queue.db");
    const seed = new WebhookQueue({ dbPath });
    seed.close();

    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath);
    raw.run(`INSERT INTO webhook_meta (key, value) VALUES ('failover:active_harness', x'00')`);
    raw.close();

    const queue = new WebhookQueue({ dbPath });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    try {
      console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
      // A corrupt persisted row must not reject startup.
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode,grok",
        queue,
        log: () => {},
      });
    } finally {
      console.warn = originalWarn;
      queue.close();
      resetWorkerFailover();
      rmSync(dir, { recursive: true, force: true });
    }

    expect(
      warnings.some((line) => line.includes("Could not restore persisted active harness")),
    ).toBe(true);
  });

  test("keeps healthy persisted rate-limit windows when the active harness is corrupt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-corrupt-active-"));
    const dbPath = join(dir, "queue.db");
    const seed = new WebhookQueue({ dbPath });
    seed.setRateLimit("grok", Date.now() + 60_000);
    seed.close();

    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath);
    raw.run(`INSERT INTO webhook_meta (key, value) VALUES ('failover:active_harness', x'00')`);
    raw.close();

    const queue = new WebhookQueue({ dbPath });
    const originalWarn = console.warn;
    try {
      console.warn = () => {};
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode,grok",
        queue,
        log: () => {},
      });
      expect(getWorkerFailover()?.manager.isLimited("grok")).toBe(true);
    } finally {
      console.warn = originalWarn;
      queue.close();
      resetWorkerFailover();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("usage-limit hint file", () => {
  test("round-trips untilMs and the reset hint", () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-hint-"));
    const path = join(dir, "hint.json");
    const previous = process.env[USAGE_LIMIT_FILE_ENV];
    process.env[USAGE_LIMIT_FILE_ENV] = path;
    try {
      writeUsageLimitHint(new UsageLimitError("2h", "monthly"));
      const hint = readUsageLimitHint(path);
      expect(hint.resetsAt).toBe("2h");
      expect(hint.period).toBe("monthly");
      expect(hint.source).toBe("text");
      expect(hint.untilMs).toBeGreaterThan(Date.now());

      // No reset time: the child leaves the window to the parent's fallback.
      writeUsageLimitHint(new UsageLimitError(undefined, "monthly"));
      expect(readUsageLimitHint(path)).toEqual({ period: "monthly", source: "text" });

      // A structured signal records its source.
      writeUsageLimitHint(new UsageLimitError("2h", undefined, "event"));
      expect(readUsageLimitHint(path)).toMatchObject({ resetsAt: "2h", source: "event" });
    } finally {
      if (previous === undefined) {
        delete process.env[USAGE_LIMIT_FILE_ENV];
      } else {
        process.env[USAGE_LIMIT_FILE_ENV] = previous;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("usage limit without a reset time", () => {
  const HOUR = 3_600_000;

  function singleHarness(now: () => number) {
    return new WorkerFailover({ checkInstalled: false, raw: "opencode", log: () => {}, now });
  }

  function windowMs(outcome: ReturnType<WorkerFailover["reportFromHint"]>, now: number): number {
    if (outcome.kind !== "exhausted") throw new Error(`expected exhausted, got ${outcome.kind}`);
    return outcome.untilMs - now;
  }

  test("doubles the fallback per consecutive limit and caps it at a day", () => {
    const now = Date.now();
    const failover = singleHarness(() => now);
    try {
      const windows = [1, 2, 3, 4, 5, 6, 7].map(() =>
        windowMs(failover.reportFromHint({ source: "event" }), now),
      );
      expect(windows).toEqual([1, 2, 4, 8, 16, 24, 24].map((hours) => hours * HOUR));
    } finally {
      failover.stop();
    }
  });

  test("a named quota period sets a floor on the first limit", () => {
    const now = Date.now();
    for (const [period, hours] of [
      ["monthly", 24],
      ["weekly", 24],
      ["daily", 4],
    ] as const) {
      const failover = singleHarness(() => now);
      try {
        expect(windowMs(failover.reportFromHint({ period, source: "event" }), now)).toBe(
          hours * HOUR,
        );
      } finally {
        failover.stop();
      }
    }
  });

  test("a known reset time or a successful run restarts the backoff", () => {
    const now = Date.now();
    const logs: string[] = [];
    const failover = new WorkerFailover({
      checkInstalled: false,
      raw: "opencode",
      log: (message) => logs.push(message),
      now: () => now,
    });
    const lastCooldown = () => logs.filter((line) => line.includes("re-checking in")).at(-1);
    try {
      failover.reportFromHint({ source: "event" });
      failover.reportFromHint({ source: "event" });
      expect(lastCooldown()).toContain("(2 in a row); re-checking in 2h");
      failover.reportFromHint({ resetsAt: "30m", source: "event" });
      failover.reportFromHint({ source: "event" });
      expect(lastCooldown()).toContain("(1 in a row); re-checking in 1h");

      failover.reportFromHint({ source: "event" });
      failover.recordSuccess();
      failover.reportFromHint({ source: "event" });
      expect(lastCooldown()).toContain("(1 in a row); re-checking in 1h");
    } finally {
      failover.stop();
    }
  });
});

describe("text-only usage limits", () => {
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;

  function singleHarness(clock: { now: number }, logs: string[] = []) {
    return new WorkerFailover({
      checkInstalled: false,
      raw: "opencode",
      log: (message) => logs.push(message),
      now: () => clock.now,
    });
  }

  function untilMs(outcome: ReturnType<WorkerFailover["reportFromHint"]>): number {
    if (outcome.kind !== "exhausted") throw new Error(`expected exhausted, got ${outcome.kind}`);
    return outcome.untilMs;
  }

  test("a first text limit sidelines the harness for about 10 minutes even with a later reset", () => {
    const clock = { now: 1_000_000 };
    const logs: string[] = [];
    const failover = singleHarness(clock, logs);
    try {
      const outcome = failover.reportFromHint({
        resetsAt: "resets in 5 hours",
        untilMs: clock.now + 5 * HOUR,
        source: "text",
      });
      expect(untilMs(outcome)).toBe(clock.now + 10 * MINUTE);
      expect(failover.manager.limitState("opencode")).toEqual({
        source: "text",
        confirmed: false,
        unconfirmedUntilMs: clock.now + 10 * MINUTE,
      });
      const notice = logs.find((line) => line.includes("may be usage-limited"));
      expect(notice).toContain("unconfirmed");
      expect(notice).toContain("rechecking at");
    } finally {
      failover.stop();
    }
  });

  test("a hint without a source is treated as text", () => {
    const clock = { now: 1_000_000 };
    const failover = singleHarness(clock);
    try {
      const outcome = failover.reportFromHint({ untilMs: clock.now + 5 * HOUR });
      expect(untilMs(outcome)).toBe(clock.now + 10 * MINUTE);
      expect(failover.manager.limitState("opencode")?.source).toBe("text");
    } finally {
      failover.stop();
    }
  });

  test("a repeated text limit trusts the stated reset time", () => {
    const clock = { now: 1_000_000 };
    const failover = singleHarness(clock);
    try {
      failover.reportFromHint({ untilMs: clock.now + 5 * HOUR, source: "text" });
      clock.now += 10 * MINUTE + 1;
      const outcome = failover.reportFromHint({
        untilMs: clock.now + 3 * HOUR,
        source: "text",
      });
      expect(untilMs(outcome)).toBe(clock.now + 3 * HOUR);
      expect(failover.manager.limitState("opencode")).toMatchObject({
        source: "text",
        confirmed: true,
      });
    } finally {
      failover.stop();
    }
  });

  test("a repeated text limit without a reset uses the escalating fallback", () => {
    const clock = { now: 1_000_000 };
    const failover = singleHarness(clock);
    try {
      expect(untilMs(failover.reportFromHint({ source: "text" }))).toBe(clock.now + 10 * MINUTE);
      clock.now += 10 * MINUTE + 1;
      expect(untilMs(failover.reportFromHint({ source: "text" }))).toBe(clock.now + HOUR);
      clock.now += HOUR + 1;
      expect(untilMs(failover.reportFromHint({ source: "text" }))).toBe(clock.now + 2 * HOUR);
    } finally {
      failover.stop();
    }
  });

  test("an event limit uses its reset time at once", () => {
    const clock = { now: 1_000_000 };
    const failover = singleHarness(clock);
    try {
      const outcome = failover.reportFromHint({
        untilMs: clock.now + 5 * HOUR,
        source: "event",
      });
      expect(untilMs(outcome)).toBe(clock.now + 5 * HOUR);
      expect(failover.manager.limitState("opencode")).toEqual({ source: "event" });
    } finally {
      failover.stop();
    }
  });

  test("a successful run clears the suspicion", () => {
    const clock = { now: 1_000_000 };
    const failover = singleHarness(clock);
    try {
      failover.reportFromHint({ untilMs: clock.now + 5 * HOUR, source: "text" });
      expect(failover.manager.limitState("opencode")?.source).toBe("text");
      failover.recordSuccess("opencode");
      expect(failover.manager.limitState("opencode")).toBeUndefined();
      clock.now += 10 * MINUTE + 1;
      const outcome = failover.reportFromHint({
        untilMs: clock.now + 5 * HOUR,
        source: "text",
      });
      expect(untilMs(outcome)).toBe(clock.now + 10 * MINUTE);
      expect(failover.manager.limitState("opencode")).toMatchObject({
        source: "text",
        confirmed: false,
      });
    } finally {
      failover.stop();
    }
  });

  test("the remembered limit state survives a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-limit-state-"));
    const dbPath = join(dir, "queue.db");
    const clock = { now: 1_000_000 };
    try {
      const firstQueue = new WebhookQueue({ dbPath });
      const first = new WorkerFailover({
        queue: firstQueue,
        checkInstalled: false,
        raw: "opencode",
        log: () => {},
        now: () => clock.now,
      });
      first.reportFromHint({ untilMs: clock.now + 5 * HOUR, source: "text" });
      first.stop();
      expect(firstQueue.getAllUsageLimitStates().opencode).toEqual({
        source: "text",
        confirmed: false,
        unconfirmedUntilMs: clock.now + 10 * MINUTE,
      });
      firstQueue.close();

      clock.now += 10 * MINUTE + 1;
      const secondQueue = new WebhookQueue({ dbPath });
      const second = new WorkerFailover({
        queue: secondQueue,
        checkInstalled: false,
        raw: "opencode",
        log: () => {},
        now: () => clock.now,
      });
      second.reportFromHint({ untilMs: clock.now + 3 * HOUR, source: "text" });
      second.stop();
      expect(second.limitedUntil("opencode")).toBe(clock.now + 3 * HOUR);
      expect(secondQueue.getAllUsageLimitStates().opencode).toMatchObject({
        source: "text",
        confirmed: true,
      });
      secondQueue.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("harness start failures", () => {
  const MINUTE = 60_000;

  test("doubles the cooldown per consecutive start failure, caps it, and resets on success", () => {
    let now = Date.now();
    const logs: string[] = [];
    const failover = new WorkerFailover({
      checkInstalled: false,
      raw: "opencode",
      log: (message) => logs.push(message),
      now: () => now,
    });
    const cooldown = () => {
      const outcome = failover.reportStartFailure();
      if (outcome.kind !== "exhausted") throw new Error(`expected exhausted, got ${outcome.kind}`);
      return outcome.untilMs - now;
    };
    try {
      const cooldowns = [1, 2, 3, 4, 5, 6, 7].map(cooldown);
      expect(cooldowns).toEqual([1, 2, 4, 8, 16, 30, 30].map((minutes) => minutes * MINUTE));
      expect(failover.allExhausted()).toBe(true);
      expect(logs).toContain(
        "🛠️  opencode failed to start 7 times in a row; not trying it again for 30m.",
      );

      // A run that started the agent resets the streak: once the open
      // cooldown is over, the next failure waits one minute again.
      failover.recordSuccess();
      now += 31 * MINUTE;
      expect(cooldown()).toBe(MINUTE);
    } finally {
      failover.stop();
    }
  });

  test("a cooldown-only pause reports the cooldown end without a quota reason", () => {
    const dir = mkdtempSync(join(tmpdir(), "failover-cooldown-pause-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    const clock = { now: 1_000_000 };
    const pauses: Array<{ untilMs: number; harness: string; reason?: string }> = [];
    const failover = new WorkerFailover({
      queue,
      checkInstalled: false,
      raw: "claude-code,codex",
      log: () => {},
      now: () => clock.now,
      onPause: (info) => pauses.push(info),
    });
    try {
      failover.reportStartFailure("claude-code");
      failover.reportStartFailure("codex");
      expect(failover.allExhausted()).toBe(true);
      expect(pauses).toEqual([{ untilMs: clock.now + MINUTE, harness: "codex" }]);
    } finally {
      failover.stop();
      queue.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mixed exhaustion (usage limit + start-failure cooldown)", () => {
  const MINUTE = 60_000;

  function mixedChain(logs: string[] = []) {
    const clock = { now: Date.now() };
    const failover = new WorkerFailover({
      checkInstalled: false,
      raw: "claude-code,opencode",
      log: (message) => logs.push(message),
      now: () => clock.now,
    });
    failover.reportFromHint({ untilMs: clock.now + 20 * MINUTE, source: "event" }, "claude-code");
    const outcome = failover.reportStartFailure("opencode");
    return { failover, clock, outcome };
  }

  test("counts a usage window plus a start cooldown as exhausted until the cooldown elapses", () => {
    const logs: string[] = [];
    const { failover, clock, outcome } = mixedChain(logs);
    try {
      expect(outcome).toEqual({ kind: "exhausted", untilMs: clock.now + MINUTE });
      expect(failover.allLimited()).toBe(false);
      expect(failover.manager.allUnavailable()).toBe(false);
      expect(failover.allExhausted()).toBe(true);
      expect(failover.exhaustionCause()).toBe("mixed");
      expect(failover.chainUsableAtMs()).toBe(clock.now + MINUTE);
      expect(harnessChainBlockedUntil(failover, clock.now)).toBe(clock.now + MINUTE);
      expect(harnessBlockedReason(clock.now + MINUTE, failover)).toBe(
        `no agent harness is available until ${new Date(clock.now + MINUTE).toISOString()} ` +
          "(usage limits and agent start failures)",
      );
      expect(logs.at(-1)).toContain(
        "⛔ No harness in the chain is usable (claude-code → opencode)",
      );

      clock.now += MINUTE + 1;
      expect(failover.allExhausted()).toBe(false);
      expect(failover.chainUsableAtMs()).toBeUndefined();
      expect(harnessChainBlockedUntil(failover, clock.now)).toBeUndefined();
      expect(failover.manager.ensureAvailableActive().name).toBe("opencode");
    } finally {
      failover.stop();
    }
  });

  test("is no longer exhausted once the usage window elapses first", () => {
    const { failover, clock } = mixedChain();
    try {
      // Push opencode's cooldown (capped at 30m) past claude-code's window.
      for (let i = 0; i < 6; i++) failover.reportStartFailure("opencode");
      expect(failover.chainUsableAtMs()).toBe(clock.now + 20 * MINUTE);
      clock.now += 20 * MINUTE + 1;
      expect(failover.allExhausted()).toBe(false);
      expect(failover.manager.ensureAvailableActive().name).toBe("claude-code");
    } finally {
      failover.stop();
    }
  });

  test("a usage limit landing on a cooling-down chain reports the earliest usable time", () => {
    const clock = { now: Date.now() };
    const pauses: number[] = [];
    const failover = new WorkerFailover({
      checkInstalled: false,
      raw: "claude-code,opencode",
      log: () => {},
      now: () => clock.now,
      onPause: ({ untilMs }) => pauses.push(untilMs),
    });
    try {
      failover.reportStartFailure("opencode");
      const outcome = failover.reportFromHint(
        { untilMs: clock.now + 60 * MINUTE, source: "event" },
        "claude-code",
      );
      expect(outcome).toEqual({ kind: "exhausted", untilMs: clock.now + MINUTE });
      expect(pauses).toEqual([clock.now + MINUTE]);
    } finally {
      failover.stop();
    }
  });

  test("runWithFailover defers without spawning while the chain is mixed-exhausted", async () => {
    const clock = { now: Date.now() };
    const failover = await startWorkerFailover({
      checkInstalled: false,
      sandboxName: "none",
      raw: "claude-code,opencode",
      log: () => {},
      now: () => clock.now,
    });
    try {
      failover.reportFromHint({ untilMs: clock.now + 60 * MINUTE, source: "event" }, "claude-code");
      failover.reportStartFailure("opencode");
      let spawns = 0;
      const result = await runWithFailover(async () => {
        spawns++;
        return 0;
      });
      expect(result).toBe("deferred");
      expect(spawns).toBe(0);
    } finally {
      resetWorkerFailover();
    }
  });
});

describe("startWorkerFailover restore", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  test("restoring windows that cover the whole chain calls onPause once", async () => {
    dir = mkdtempSync(join(tmpdir(), "failover-restore-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    const untilMs = Date.now() + 6 * 24 * 60 * 60 * 1000;
    try {
      queue.setRateLimit("opencode", untilMs);
      const pauses: Array<{ untilMs: number; harness: string }> = [];
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode",
        queue,
        log: () => {},
        onPause: (info) => pauses.push(info),
      });
      expect(pauses).toEqual([{ untilMs, harness: "opencode" }]);
      expect(getWorkerFailover()?.allLimited()).toBe(true);
    } finally {
      resetWorkerFailover();
      queue.close();
    }
  });

  test("restoring only a quota hold reports a quota pause with its reset", async () => {
    dir = mkdtempSync(join(tmpdir(), "failover-restore-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    const now = 1_800_000_000_000;
    const HOUR = 3_600_000;
    try {
      queue.setQuotaSnapshot("opencode", {
        observedAtMs: now,
        windows: { five_hour: { utilization: 0.95, resetsAtMs: now + HOUR } },
      });
      const pauses: Array<{ untilMs: number; harness: string; reason?: string }> = [];
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode",
        queue,
        log: () => {},
        now: () => now,
        onPause: (info) => pauses.push(info),
      });
      expect(pauses).toEqual([{ untilMs: now + HOUR, harness: "opencode", reason: "quota" }]);
    } finally {
      resetWorkerFailover();
      queue.close();
    }
  });

  test("restoring a partially limited chain does not pause", async () => {
    dir = mkdtempSync(join(tmpdir(), "failover-restore-"));
    const queue = new WebhookQueue({ dbPath: join(dir, "queue.db") });
    try {
      queue.setRateLimit("opencode", Date.now() + 60_000);
      let pauses = 0;
      await startWorkerFailover({
        checkInstalled: false,
        sandboxName: "none",
        raw: "opencode,codex",
        queue,
        log: () => {},
        onPause: () => pauses++,
      });
      expect(pauses).toBe(0);
    } finally {
      resetWorkerFailover();
      queue.close();
    }
  });
});

describe("harnessChainBlockedUntil", () => {
  function fake(allLimited: boolean, windows: Record<string, number>): WorkerFailover {
    // Real `earliestChainResetMs` over a fake chain whose entries are the window keys.
    return Object.assign(Object.create(WorkerFailover.prototype), {
      allLimited: () => allLimited,
      allExhausted: () => allLimited,
      now: () => 0,
      manager: { windows: () => windows },
      chain: { entries: Object.keys(windows).map((name) => ({ name })) },
    }) as WorkerFailover;
  }

  test("returns the earliest future window only while every harness is limited", () => {
    const now = 1_000;
    expect(harnessChainBlockedUntil(null, now)).toBeUndefined();
    expect(harnessChainBlockedUntil(fake(false, { a: 5_000 }), now)).toBeUndefined();
    expect(harnessChainBlockedUntil(fake(true, { a: 9_000, b: 5_000, c: 500 }), now)).toBe(5_000);
    expect(harnessChainBlockedUntil(fake(true, { a: 500 }), now)).toBeUndefined();
  });

  test("words the reason with the ISO resume time", () => {
    expect(harnessBlockedReason(Date.parse("2026-11-20T04:00:12.689Z"))).toBe(
      "no agent harness is available until 2026-11-20T04:00:12.689Z (usage limit)",
    );
  });
});
