/** `GET /api/advisor` (and `devintern worker advise --json`). */

import { readAdvisor } from "../advisor/evaluate";
import type { DashboardData } from "./dashboard-data";
import { badRequest } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

/**
 * Evaluate the advisor's checks now, read-only.
 *
 * @param params - `all` (`true` or `false`, default false): include dismissed and resolved findings
 */
export function handleAdvisor(data: DashboardData, params: URLSearchParams): ApiResponse {
  const all = params.get("all") ?? "false";
  if (all !== "true" && all !== "false") return badRequest("all must be true or false");
  try {
    const target = { dbPath: data.queueDbPath, workspaceDir: data.workspaceDir };
    return { status: 200, body: readAdvisor(target, { all: all === "true" }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not read the workspace database: ${message}` } };
  }
}
