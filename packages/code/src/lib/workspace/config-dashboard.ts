/**
 * `[dashboard]` access settings parsing, split out of `config.ts` to keep it
 * within its file-length budget.
 */

import {
  DASHBOARD_ACCESS_LEVELS,
  DASHBOARD_PAGE_CHAT_LEVELS,
  defaultDashboardAccessSettings,
} from "../observability/dashboard-access";
import type { DashboardAccessSettings } from "../observability/dashboard-access";
import { parseDashboardAllowedOriginList } from "../observability/dashboard-origins";
import { asTable, readOptionalBoolean, readStringList } from "./config-readers";
import type { DashboardSettings } from "./config-types";

const DASHBOARD_KEYS = new Set(["allowed_origins", "tailscale_autodetect", "access"]);

/**
 * Parse `[dashboard.access]`: per-level lists of Tailscale logins or `"*"`.
 * A level that is not set keeps its default (`read`/`act`: `["*"]`, `admin`:
 * loopback only). `page_chat_level` (`"admin"` by default, or `"act"`) is the level
 * assistant chats about a run, PR or plan need.
 */
export function parseDashboardAccessSection(
  value: unknown,
  errors: string[],
): DashboardAccessSettings {
  const label = "[dashboard.access]";
  const table = asTable(value, label, errors);
  const settings = defaultDashboardAccessSettings();
  for (const key of Object.keys(table)) {
    if (
      key !== "page_chat_level" &&
      !(DASHBOARD_ACCESS_LEVELS as readonly string[]).includes(key)
    ) {
      errors.push(
        `${label}.${key} is not supported; known keys: ${[...DASHBOARD_ACCESS_LEVELS, "page_chat_level"].join(", ")}.`,
      );
    }
  }
  const pageChatLevel = table.page_chat_level;
  if (pageChatLevel !== undefined) {
    if (
      typeof pageChatLevel === "string" &&
      (DASHBOARD_PAGE_CHAT_LEVELS as readonly string[]).includes(pageChatLevel)
    ) {
      settings.pageChatLevel = pageChatLevel as DashboardAccessSettings["pageChatLevel"];
    } else {
      errors.push(
        `${label}.page_chat_level must be one of ${DASHBOARD_PAGE_CHAT_LEVELS.map((level) => `"${level}"`).join(", ")}.`,
      );
    }
  }
  for (const level of DASHBOARD_ACCESS_LEVELS) {
    if (table[level] === undefined) continue;
    const entries = readStringList(table, level, label, errors);
    for (const entry of entries) {
      if (entry !== "*" && /[\s*]/.test(entry)) {
        errors.push(
          `${label}.${level} entry "${entry}" is invalid: use a Tailscale login (e.g. alice@example.com) or "*".`,
        );
      }
    }
    settings[level] = entries;
  }
  return settings;
}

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
    access: parseDashboardAccessSection(table.access, errors),
  };
}
