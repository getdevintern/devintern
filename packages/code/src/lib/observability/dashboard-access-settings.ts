/**
 * Live `[dashboard.access]` for the standalone `devintern dashboard
 * --workspace`: re-read workspace.toml when it changes, so grants apply
 * without a restart (the worker gets the same from its config reloader).
 */

import { statSync } from "fs";

import { loadWorkspaceConfig } from "../workspace/config";
import type { DashboardAccessSettings } from "./dashboard-access";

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
