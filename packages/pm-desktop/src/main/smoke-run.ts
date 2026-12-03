/**
 * Electron wiring for launch smoke mode (see `smoke-test.ts` for the pure logic).
 *
 * Side effects are isolated: a throwaway `userData` dir (settings, single-
 * instance lock, tokens), analytics and Sentry disabled, and the caller skips
 * auto-update and Quick Capture registration.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import type { BrowserWindow } from "electron";
import {
  RENDERER_PROBE_SCRIPT,
  SMOKE_PROBE_INTERVAL_MS,
  SMOKE_TIMEOUT_MS,
  createSmokeOutcome,
  formatSmokeResult,
  interpretProbe,
} from "./smoke-test.ts";
import type { SmokeOutcome } from "./smoke-test.ts";

let outcome: SmokeOutcome | undefined;

function finish(result: Parameters<typeof formatSmokeResult>[0]): void {
  const { line, exitCode } = formatSmokeResult(result);
  process.stdout.write(`${line}\n`);
  // `exit` (not `quit`) skips before-quit hooks; nothing there applies here.
  app.exit(exitCode);
}

/**
 * Call before `app.whenReady()`. Points userData at a temp dir, opts out of
 * telemetry there, starts the timeout, and turns uncaught main-process errors
 * into a failure.
 */
export function prepareSmokeTest(): void {
  process.env.SENTRY_DISABLED = "1";
  // Left behind for the OS to clean: Chromium keeps writing profile files
  // during shutdown, so removing it before exit would be incomplete anyway.
  const userDataDir = mkdtempSync(join(tmpdir(), "pm-desktop-smoke-"));
  writeFileSync(
    join(userDataDir, "settings.json"),
    JSON.stringify({ analyticsEnabled: false }),
    "utf8",
  );
  app.setPath("userData", userDataDir);

  outcome = createSmokeOutcome({ timeoutMs: SMOKE_TIMEOUT_MS, onSettle: finish });
  const failOnError = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    outcome?.fail(`main process error: ${message}`);
  };
  process.on("uncaughtException", failOnError);
  process.on("unhandledRejection", failOnError);
}

function probeUntilRendered(window: BrowserWindow, current: SmokeOutcome): void {
  const probe = async (): Promise<void> => {
    if (current.settled || window.isDestroyed()) return;
    let value: unknown;
    try {
      value = await window.webContents.executeJavaScript(RENDERER_PROBE_SCRIPT, true);
    } catch (error) {
      current.fail(`renderer probe threw: ${error instanceof Error ? error.message : error}`);
      return;
    }
    const status = interpretProbe(value);
    if (status === "rendered") {
      current.succeed(app.getVersion());
    } else if (status === "pending") {
      setTimeout(() => void probe(), SMOKE_PROBE_INTERVAL_MS);
    } else {
      current.fail(status.failure);
    }
  };
  void probe();
}

/** Watch the main window until the renderer has rendered, crashed, or timed out. */
export function watchSmokeWindow(window: BrowserWindow): void {
  const current = outcome;
  if (!current) return;
  const { webContents } = window;
  webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) current.fail(`renderer load failed (${code} ${description}) ${url}`);
  });
  webContents.on("render-process-gone", (_event, details) => {
    current.fail(`renderer process gone: ${details.reason}`);
  });
  webContents.on("preload-error", (_event, preloadPath, error) => {
    current.fail(`preload error in ${preloadPath}: ${error.message}`);
  });
  webContents.once("did-finish-load", () => probeUntilRendered(window, current));
}
