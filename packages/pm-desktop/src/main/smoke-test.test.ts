import { describe, expect, test } from "bun:test";
import {
  createSmokeOutcome,
  formatSmokeResult,
  interpretProbe,
  isSmokeTestMode,
} from "./smoke-test.ts";
import type { SmokeResult, SmokeTimers } from "./smoke-test.ts";

describe("isSmokeTestMode", () => {
  test("detects the CLI switch anywhere in argv", () => {
    expect(isSmokeTestMode(["/app/DevIntern PM", "--no-sandbox", "--smoke-test"], {})).toBe(true);
  });

  test("detects the env var", () => {
    expect(isSmokeTestMode(["app"], { PM_DESKTOP_SMOKE_TEST: "1" })).toBe(true);
    expect(isSmokeTestMode(["app"], { PM_DESKTOP_SMOKE_TEST: " TRUE " })).toBe(true);
  });

  test("normal launches are not smoke mode", () => {
    expect(isSmokeTestMode(["app"], {})).toBe(false);
    expect(isSmokeTestMode(["app", "--smoke-test-other"], {})).toBe(false);
    expect(isSmokeTestMode(["app"], { PM_DESKTOP_SMOKE_TEST: "0" })).toBe(false);
    expect(isSmokeTestMode(["app"], { PM_DESKTOP_SMOKE_TEST: "" })).toBe(false);
  });
});

describe("formatSmokeResult", () => {
  test("OK line carries the version and exits 0", () => {
    expect(formatSmokeResult({ ok: true, version: "1.2.3" })).toEqual({
      line: "PM_DESKTOP_SMOKE_OK 1.2.3",
      exitCode: 0,
    });
  });

  test("FAIL line is a single line and exits non-zero", () => {
    const { line, exitCode } = formatSmokeResult({ ok: false, reason: "boom\n  at x\n" });
    expect(line).toBe("PM_DESKTOP_SMOKE_FAIL boom at x");
    expect(exitCode).toBe(1);
    expect(formatSmokeResult({ ok: false, reason: "  " }).line).toBe(
      "PM_DESKTOP_SMOKE_FAIL unknown",
    );
  });
});

describe("interpretProbe", () => {
  test("maps probe values", () => {
    expect(interpretProbe("rendered")).toBe("rendered");
    expect(interpretProbe("pending")).toBe("pending");
    expect(interpretProbe("missing-root")).toEqual({ failure: "renderer has no #root element" });
    expect(interpretProbe("error-boundary")).toEqual({
      failure: "renderer error boundary shown",
    });
    expect(interpretProbe(undefined)).toEqual({
      failure: "unexpected renderer probe result: undefined",
    });
  });
});

function fakeTimers(): SmokeTimers & { fire(): void; cleared: boolean; delay?: number } {
  let pending: (() => void) | undefined;
  const timers = {
    cleared: false,
    delay: undefined as number | undefined,
    setTimeout(fn: () => void, ms: number) {
      pending = fn;
      timers.delay = ms;
      return 1;
    },
    clearTimeout() {
      timers.cleared = true;
      pending = undefined;
    },
    fire() {
      pending?.();
    },
  };
  return timers;
}

describe("createSmokeOutcome", () => {
  test("succeeds once and clears the timeout", () => {
    const timers = fakeTimers();
    const results: SmokeResult[] = [];
    const outcome = createSmokeOutcome({
      timeoutMs: 60_000,
      onSettle: (r) => results.push(r),
      timers,
    });
    expect(timers.delay).toBe(60_000);
    outcome.succeed("0.9.14");
    outcome.fail("late crash");
    timers.fire();
    expect(results).toEqual([{ ok: true, version: "0.9.14" }]);
    expect(timers.cleared).toBe(true);
    expect(outcome.settled).toBe(true);
  });

  test("first failure wins", () => {
    const timers = fakeTimers();
    const results: SmokeResult[] = [];
    const outcome = createSmokeOutcome({ timeoutMs: 10, onSettle: (r) => results.push(r), timers });
    outcome.fail("renderer process gone: crashed");
    outcome.succeed("1.0.0");
    expect(results).toEqual([{ ok: false, reason: "renderer process gone: crashed" }]);
  });

  test("times out when nothing settles", () => {
    const timers = fakeTimers();
    const results: SmokeResult[] = [];
    const outcome = createSmokeOutcome({
      timeoutMs: 60_000,
      onSettle: (r) => results.push(r),
      timers,
    });
    expect(outcome.settled).toBe(false);
    timers.fire();
    expect(results).toEqual([{ ok: false, reason: "timed out after 60000 ms" }]);
  });
});
