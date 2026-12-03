/**
 * Electron main process entry.
 */

import { BrowserWindow, app } from "electron";
import { appOpenedProps, shutdownAnalytics, track } from "./analytics.ts";
import {
  captureError,
  initErrorTrackingFromSettings,
  shutdownErrorTracking,
} from "./error-tracking.ts";
import {
  initAutoUpdate,
  resolveElectronAutoUpdater,
  startAutoUpdateChecks,
  stopAutoUpdateChecks,
} from "./auto-update.ts";
import { registerIpcHandlers } from "./ipc.ts";
import { installAppMenu } from "./menu.ts";
import { augmentPath } from "./path-fix.ts";
import { disposeQuickCapture, syncQuickCaptureRegistration } from "./quick-capture.ts";
import { prepareSmokeTest, watchSmokeWindow } from "./smoke-run.ts";
import { isSmokeTestMode } from "./smoke-test.ts";
import { createWindow } from "./window.ts";

augmentPath();

// Release CI launch check: temp userData, no telemetry/updates, exit after render.
const smokeTest = isSmokeTestMode(process.argv, process.env);
if (smokeTest) prepareSmokeTest();

// Report main-process crashes and unhandled rejections to Sentry (no-op
// without a baked DSN). We keep the app alive — Electron decides on quit.
process.on("uncaughtException", (error) => {
  console.error("❌ Uncaught exception:", error);
  void captureError(error);
});
process.on("unhandledRejection", (reason) => {
  console.error("❌ Unhandled rejection:", reason);
  void captureError(reason);
});

// Smoke runs use their own temp userData, so they never contend for the lock.
const hasLock = smokeTest || app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  if (!smokeTest) void initErrorTrackingFromSettings(app.getVersion());

  // Claim the application menu before Electron's default `will-finish-launching`
  // handler installs `role: "appMenu"` (native About → "Electron" in dev).
  installAppMenu({ createWindow });

  app.on("second-instance", () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) {
      if (window.isMinimized()) window.restore();
      window.focus();
    }
  });

  void app.whenReady().then(async () => {
    // Re-apply identity now that `app.getVersion()` is fully resolved.
    installAppMenu({ createWindow });
    registerIpcHandlers({ createWindow });
    // Register the Quick Capture global shortcut per persisted settings.
    // Registration failures surface through Settings; never block startup.
    if (!smokeTest) void syncQuickCaptureRegistration();

    if (app.isPackaged && !smokeTest) {
      // Dynamic import: unpackaged/dev never loads electron-updater.
      // Do NOT destructure `{ autoUpdater }` from the import — CJS/ESM interop
      // often leaves the named export undefined (electron-builder#7976).
      const electronUpdater = await import("electron-updater");
      const autoUpdater = resolveElectronAutoUpdater(electronUpdater);
      initAutoUpdate({
        isPackaged: true,
        currentVersion: app.getVersion(),
        createUpdater: () => autoUpdater,
      });
      startAutoUpdateChecks();
    } else {
      initAutoUpdate({
        isPackaged: false,
        currentVersion: app.getVersion(),
      });
    }

    if (smokeTest) {
      watchSmokeWindow(createWindow());
      return;
    }

    createWindow();
    void track("app_opened", appOpenedProps(app.getVersion()));

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("before-quit", () => {
    stopAutoUpdateChecks();
    disposeQuickCapture();
    void shutdownAnalytics();
    void shutdownErrorTracking();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
