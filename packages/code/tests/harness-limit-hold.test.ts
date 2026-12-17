import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  heldUsageLimit,
  holdLimitedHarness,
  resetHeldUsageLimits,
} from "../src/lib/agent/harness-limit-hold";
import {
  ensureWorkerFailover,
  getWorkerFailover,
  resetWorkerFailover,
} from "../src/lib/worker/failover";
import {
  RATE_LIMIT_FALLBACK_MS,
  RATE_LIMIT_PERIOD_FLOOR_MS,
  WORKER_CHILD_ENV,
} from "../src/lib/worker/usage-limit-protocol";

const harness = { name: "claude-code" };

describe("holdLimitedHarness in a long-lived process", () => {
  const ambientChild = process.env[WORKER_CHILD_ENV];
  let clock: { mockRestore(): void } | undefined;

  function at(ms: number): void {
    clock?.mockRestore();
    clock = spyOn(Date, "now").mockReturnValue(ms);
  }

  afterEach(() => {
    clock?.mockRestore();
    clock = undefined;
    resetHeldUsageLimits();
    resetWorkerFailover();
    if (ambientChild === undefined) delete process.env[WORKER_CHILD_ENV];
    else process.env[WORKER_CHILD_ENV] = ambientChild;
  });

  for (const [name, period, cooldownMs] of [
    ["no reset time", undefined, RATE_LIMIT_FALLBACK_MS],
    ["only a quota period", "weekly", RATE_LIMIT_PERIOD_FLOOR_MS.weekly],
  ] as const) {
    test(`a limit with ${name} is held for the fallback cooldown only`, () => {
      delete process.env[WORKER_CHILD_ENV];
      resetWorkerFailover();
      const start = Date.now();
      at(start);
      holdLimitedHarness(harness, { limited: true, ...(period ? { period } : {}) });

      at(start + cooldownMs - 1);
      expect(heldUsageLimit(harness)).toBeDefined();
      at(start + cooldownMs);
      expect(heldUsageLimit(harness)).toBeUndefined();
    });
  }

  test("the window is recorded with the process's own failover", () => {
    delete process.env[WORKER_CHILD_ENV];
    resetWorkerFailover();
    ensureWorkerFailover();
    holdLimitedHarness(harness, { limited: true });
    expect(getWorkerFailover()?.limitedUntil(harness.name)).toBeGreaterThan(Date.now());
  });
});
