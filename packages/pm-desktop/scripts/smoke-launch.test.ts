import { describe, expect, test } from "bun:test";
import { evaluateSmokeRun, parseSmokeLaunchArgs } from "./smoke-launch.ts";

const base = { exitCode: 0, signal: null, output: "", timedOut: false };

describe("evaluateSmokeRun", () => {
  test("passes on exit 0 with the OK line", () => {
    expect(evaluateSmokeRun({ ...base, output: "noise\nPM_DESKTOP_SMOKE_OK 0.9.14\n" })).toEqual({
      ok: true,
      line: "PM_DESKTOP_SMOKE_OK 0.9.14",
    });
  });

  test("fails on exit 0 without the OK line", () => {
    expect(evaluateSmokeRun({ ...base, output: "started\n" }).ok).toBe(false);
  });

  test("reports the app's FAIL line", () => {
    expect(
      evaluateSmokeRun({ ...base, exitCode: 1, output: "PM_DESKTOP_SMOKE_FAIL timed out\n" }),
    ).toEqual({ ok: false, error: "PM_DESKTOP_SMOKE_FAIL timed out" });
  });

  test("fails on non-zero exit, signal, or hard timeout even with an OK line", () => {
    const output = "PM_DESKTOP_SMOKE_OK 1.0.0\n";
    expect(evaluateSmokeRun({ ...base, exitCode: 2, output }).ok).toBe(false);
    expect(evaluateSmokeRun({ ...base, exitCode: null, signal: "SIGTRAP", output })).toEqual({
      ok: false,
      error: "app ended with signal SIGTRAP without a PM_DESKTOP_SMOKE_OK line",
    });
    expect(evaluateSmokeRun({ ...base, timedOut: true, output }).ok).toBe(false);
  });
});

describe("parseSmokeLaunchArgs", () => {
  test("splits options from the command", () => {
    expect(
      parseSmokeLaunchArgs(["--timeout-seconds", "30", "--", "./app", "--smoke-test"]),
    ).toEqual({ timeoutSeconds: 30, command: ["./app", "--smoke-test"] });
    expect(parseSmokeLaunchArgs(["./app"])).toEqual({ timeoutSeconds: 120, command: ["./app"] });
  });

  test("rejects a missing command or bad timeout", () => {
    expect(() => parseSmokeLaunchArgs(["--"])).toThrow("missing command");
    expect(() => parseSmokeLaunchArgs(["--timeout-seconds", "x", "--", "a"])).toThrow();
  });
});
