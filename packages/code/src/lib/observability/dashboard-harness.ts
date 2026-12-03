/**
 * `POST /api/harnesses/:name/clear-limit` — clear a recorded harness
 * usage-limit window (or set one with `{ until }`).
 *
 * Uses the same shared action as `devintern worker harness clear-limit`, so a
 * running worker drops its in-memory window through the control mailbox and the
 * dashboard sees the same outcome.
 */

import type { ApiResponse, DashboardData } from "./dashboard-api";
import { clearHarnessLimitAction } from "../worker/harness-limit";

/** How long a dashboard request waits for the worker's answer. */
const DASHBOARD_CLEAR_WAIT_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Clear (or manually set) one harness's usage-limit window.
 *
 * @param data - Dashboard data source (workspace and queue database)
 * @param rawName - Harness name from the path
 * @param raw - Decoded JSON body (`{ until?: iso }`), or undefined
 */
export async function handleClearHarnessLimit(
  data: DashboardData,
  rawName: string,
  raw: unknown,
): Promise<ApiResponse> {
  let name: string;
  try {
    name = decodeURIComponent(rawName).trim();
  } catch {
    return { status: 400, body: { error: "invalid harness name" } };
  }
  if (!name) return { status: 400, body: { error: "harness name is required" } };
  let untilMs: number | undefined;
  if (isRecord(raw) && raw.until !== undefined && raw.until !== null) {
    if (typeof raw.until !== "string") {
      return { status: 400, body: { error: "until must be an ISO-8601 string" } };
    }
    untilMs = Date.parse(raw.until);
    if (!Number.isFinite(untilMs)) {
      return { status: 400, body: { error: "until must be an ISO-8601 string" } };
    }
  }
  const outcome = await clearHarnessLimitAction({
    workspaceDir: data.workspaceDir,
    dbPath: data.queueDbPath,
    harness: name,
    actor: "dashboard",
    ...(untilMs !== undefined ? { untilMs } : {}),
    waitMs: DASHBOARD_CLEAR_WAIT_MS,
  });
  if (!outcome.ok) return { status: 400, body: { error: outcome.error } };
  return { status: 200, body: outcome.result };
}
