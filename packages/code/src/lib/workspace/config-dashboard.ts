/**
 * `[dashboard]` access settings parsing, split out of `config.ts` to keep it
 * within its file-length budget.
 */

import { parseDashboardAllowedOriginList } from "../observability/dashboard-origins";
import { asTable, readOptionalBoolean, readStringList } from "./config-readers";
import type { DashboardSettings } from "./config-types";

const DASHBOARD_KEYS = new Set(["allowed_origins", "tailscale_autodetect"]);

/** Parse `[dashboard]` access settings. */
export function parseDashboardSection(
  document: Record<string, unknown>,
  errors: string[],
): DashboardSettings {
  const table = asTable(document.dashboard, "[dashboard]", errors);
  for (const key of Object.keys(table)) {
    if (!DASHBOARD_KEYS.has(key)) {
      errors.push(
        `[dashboard].${key} is not supported; known keys: ${[...DASHBOARD_KEYS].join(", ")}.`,
      );
    }
  }
  const entries = readStringList(table, "allowed_origins", "[dashboard]", errors);
  const parsed = parseDashboardAllowedOriginList(entries, "[dashboard].allowed_origins");
  errors.push(...parsed.errors);
  return {
    allowedOrigins: parsed.origins,
    tailscaleAutodetect:
      readOptionalBoolean(table, "tailscale_autodetect", "[dashboard]", errors) ?? true,
  };
}
