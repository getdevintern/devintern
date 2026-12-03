/**
 * Launch smoke mode: pure logic (no Electron imports) so it is unit-testable.
 *
 * Release CI launches the packaged app with `--smoke-test` (or
 * `PM_DESKTOP_SMOKE_TEST=1`). The app starts normally, waits for the React
 * root to render, prints one {@link SMOKE_OK_PREFIX} / {@link SMOKE_FAIL_PREFIX}
 * line to stdout, and exits. The Electron wiring lives in `smoke-run.ts`.
 */

export const SMOKE_TEST_SWITCH = "--smoke-test";
export const SMOKE_TEST_ENV = "PM_DESKTOP_SMOKE_TEST";
export const SMOKE_OK_PREFIX = "PM_DESKTOP_SMOKE_OK";
export const SMOKE_FAIL_PREFIX = "PM_DESKTOP_SMOKE_FAIL";
/** Upper bound for the whole launch → rendered check. */
export const SMOKE_TIMEOUT_MS = 60_000;
/** How often the renderer is probed after `did-finish-load`. */
export const SMOKE_PROBE_INTERVAL_MS = 250;

/** True when the app was launched in smoke mode via CLI switch or env var. */
export function isSmokeTestMode(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (argv.includes(SMOKE_TEST_SWITCH)) return true;
  const value = env[SMOKE_TEST_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

export type SmokeResult = { ok: true; version: string } | { ok: false; reason: string };

/** The single stdout line CI greps for, and the process exit code. */
export function formatSmokeResult(result: SmokeResult): { line: string; exitCode: number } {
  if (result.ok) {
    return { line: `${SMOKE_OK_PREFIX} ${result.version}`, exitCode: 0 };
  }
  const reason = result.reason.replaceAll(/\s+/g, " ").trim() || "unknown";
  return { line: `${SMOKE_FAIL_PREFIX} ${reason}`, exitCode: 1 };
}

/**
 * Runs in the renderer via `executeJavaScript`. Rendered = the React root has
 * children and the error boundary's crash screen is not showing.
 */
export const RENDERER_PROBE_SCRIPT = `(() => {
  const root = document.getElementById("root");
  if (!root) return "missing-root";
  if (document.querySelector("[data-error-boundary]")) return "error-boundary";
  return root.childElementCount > 0 ? "rendered" : "pending";
})()`;

export type ProbeStatus = "rendered" | "pending" | { failure: string };

/** Map the probe's return value to a decision. */
export function interpretProbe(value: unknown): ProbeStatus {
  if (value === "rendered") return "rendered";
  if (value === "pending") return "pending";
  if (value === "missing-root") return { failure: "renderer has no #root element" };
  if (value === "error-boundary") return { failure: "renderer error boundary shown" };
  return { failure: `unexpected renderer probe result: ${String(value)}` };
}

export interface SmokeTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SmokeOutcome {
  succeed(version: string): void;
  fail(reason: string): void;
  readonly settled: boolean;
}

/**
 * Settle-once outcome with a hard timeout. The first `succeed`/`fail` (or the
 * timeout) wins; later calls are ignored so a late crash cannot flip an OK.
 */
export function createSmokeOutcome(options: {
  timeoutMs: number;
  onSettle: (result: SmokeResult) => void;
  timers?: SmokeTimers;
}): SmokeOutcome {
  const timers: SmokeTimers = options.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  let settled = false;
  const settle = (result: SmokeResult): void => {
    if (settled) return;
    settled = true;
    timers.clearTimeout(timer);
    options.onSettle(result);
  };
  const timer = timers.setTimeout(() => {
    settle({ ok: false, reason: `timed out after ${options.timeoutMs} ms` });
  }, options.timeoutMs);
  return {
    succeed: (version) => settle({ ok: true, version }),
    fail: (reason) => settle({ ok: false, reason }),
    get settled() {
      return settled;
    },
  };
}
