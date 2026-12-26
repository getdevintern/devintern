/**
 * The advisor over HTTP: `GET /api/advisor` (and `devintern worker advise
 * --json`), and the Dismiss / Mark as fixed / Reopen actions
 * (`POST /api/advisor/findings/:key/dismiss|fixed|reopen`). Dismiss and Reopen
 * take the keys of opportunities and results too and then answer
 * `{ opportunity }` or `{ result }`.
 */

import { existsSync } from "fs";

import { advisorNoun, isOpportunityKey, setAdvisorStatus } from "../advisor/change-status";
import { readAdvisor } from "../advisor/evaluate";
import type { DashboardData } from "./dashboard-data";
import { badRequest, conflict } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";

/**
 * Evaluate the advisor's checks now, read-only.
 *
 * @param params - `all` (`true` or `false`, default false): include dismissed, fixed and resolved ones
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

const FINDING_ACTION_PATH = /^\/api\/advisor\/findings\/([^/]+)\/(dismiss|fixed|reopen)$/;
/** Longest dismissal reason stored. */
const MAX_REASON_CHARS = 500;

/** The optional `reason` of a dismiss body, or why the body is invalid. */
function parseReason(body: unknown): { reason?: string } | { error: string } {
  if (typeof body !== "object" || body === null || !("reason" in body)) return {};
  if (typeof body.reason !== "string") return { error: "reason must be a string" };
  const reason = body.reason.trim();
  if (reason.length > MAX_REASON_CHARS) {
    return { error: `reason must be at most ${MAX_REASON_CHARS} characters` };
  }
  return reason ? { reason } : {};
}

function decodeKey(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * Route `POST /api/advisor/findings/:key/dismiss|fixed|reopen`; null for any
 * other path. The key is URL-encoded, and dismiss takes an optional `{ reason }`.
 */
export async function routeAdvisorWrite(
  data: DashboardData,
  pathname: string,
  readBody: () => Promise<unknown>,
): Promise<ApiResponse | null> {
  const match = FINDING_ACTION_PATH.exec(pathname);
  if (!match) return null;
  const key = decodeKey(match[1]);
  if (key === null) return badRequest("finding key is not valid URL encoding");
  const action = match[2];
  const parsed = action === "dismiss" ? parseReason(await readBody()) : {};
  if ("error" in parsed) return badRequest(parsed.error);
  const noun = advisorNoun(key);
  const notFound = { status: 404, body: { error: `no advisor ${noun} "${key}"` } };
  if (!existsSync(data.queueDbPath)) {
    // Opportunities are listed before the first start, but there is nowhere to store a decision.
    return isOpportunityKey(key)
      ? conflict("there is no worker database yet; start the worker once, then try again")
      : notFound;
  }
  try {
    const change = setAdvisorStatus(
      { dbPath: data.queueDbPath, workspaceDir: data.workspaceDir },
      key,
      action === "dismiss"
        ? { status: "dismissed", ...parsed }
        : { status: action === "fixed" ? "fixed" : "open" },
    );
    if (change.ok) {
      const { ok: _ok, ...body } = change;
      return { status: 200, body };
    }
    if (change.reason === "not_found") return notFound;
    return change.reason === "not_a_problem"
      ? conflict(
          `"${key}" is ${noun === "result" ? "a" : "an"} ${noun}, not a problem to mark as fixed; dismiss it instead`,
        )
      : conflict(`${noun} "${key}" is already resolved; there is nothing to change`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 500, body: { error: `could not change the ${noun}: ${message}` } };
  }
}
