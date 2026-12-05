/**
 * Live `[dashboard.access]` for the standalone `devintern dashboard` (the
 * `--workspace` one, else the default workspace): re-read workspace.toml when
 * it changes, so grants apply without a restart (the worker gets the same
 * from its config reloader).
 */

import { statSync } from "fs";

import { loadWorkspaceConfig } from "../workspace/config";
import type { DashboardAccessSettings } from "./dashboard-access";

/**
 * Grants used while workspace.toml cannot be loaded: remote callers keep
 * read access but cannot act, so a broken file never opens the dashboard
 * wider than the owner configured. Local callers stay admin.
 */
export function failClosedDashboardAccessSettings(): DashboardAccessSettings {
  return { read: ["*"], act: [], admin: [], pageChatLevel: "admin" };
}

/**
 * Load a workspace's `[dashboard.access]` and keep it live. When the file
 * cannot be loaded, remote callers are read-only
 * ({@link failClosedDashboardAccessSettings}) until it loads again.
 *
 * @param configPath - workspace.toml
 */
export function loadWorkspaceAccessSettings(configPath: string): () => DashboardAccessSettings {
  let initial: DashboardAccessSettings;
  try {
    initial = loadWorkspaceConfig(configPath).dashboard.access;
  } catch (error) {
    console.warn(
      `⚠️  Could not load [dashboard.access] from ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.warn("   Other devices are read-only until workspace.toml loads again.");
    initial = failClosedDashboardAccessSettings();
  }
  return workspaceAccessSettingsSource(configPath, initial);
}

/**
 * A getter returning the workspace's current `[dashboard.access]`. A file
 * that stops parsing keeps the last good grants (and warns once per change).
 *
 * @param configPath - workspace.toml
 * @param initial - Grants loaded at startup
 */
export function workspaceAccessSettingsSource(
  configPath: string,
  initial: DashboardAccessSettings,
): () => DashboardAccessSettings {
  let current = initial;
  let seen = mtimeOf(configPath);
  return () => {
    const mtime = mtimeOf(configPath);
    if (mtime === seen) return current;
    seen = mtime;
    try {
      current = loadWorkspaceConfig(configPath).dashboard.access;
    } catch (error) {
      console.warn(
        `⚠️  Keeping the previous [dashboard.access]: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return current;
  };
}

function mtimeOf(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}
