/**
 * Read `[defaults].harness_quota_reserve_percent` from the workspace config for
 * read-only views (`usage-status`, `worker status`, `worker add`) that do not
 * hold the worker's live config object.
 */

import { existsSync, statSync } from "fs";

import { loadWorkspaceConfig } from "../workspace/config";
import { workspaceConfigPath } from "../workspace/paths";
import {
  DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
  normalizeQuotaReservePercent,
} from "./harness-quota";

let cached: { key: string; percent: number } | null = null;

/** The configured reserve percentage, defaulting when the config is absent or unreadable. */
export function readConfiguredHarnessQuotaReservePercent(workspaceDir: string): number {
  try {
    const path = workspaceConfigPath(workspaceDir);
    if (!existsSync(path)) return DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT;
    const stat = statSync(path);
    const key = `${path}:${stat.mtimeMs}:${stat.size}`;
    if (cached?.key === key) return cached.percent;
    const percent = normalizeQuotaReservePercent(
      loadWorkspaceConfig(path).defaults.harnessQuotaReservePercent,
    );
    cached = { key, percent };
    return percent;
  } catch {
    return DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT;
  }
}
