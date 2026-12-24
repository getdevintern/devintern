/**
 * Side effects of an agent PR leaving the open state: resolve or refresh the
 * notifications about it and settle its deferred PR-driven runs. Split out of
 * `worker-state.ts`, whose close paths call {@link settleClosedAgentPr} after
 * the registry row is closed.
 */

import type { Database } from "bun:sqlite";

import { notifyPrClosed } from "../notifications/event-rules";
import { abandonDeferredPrRuns, closedPrReason } from "./deferred-pr-runs";

/** The `agent_prs` columns the close side effects need. */
interface ClosedAgentPrRow {
  web_url: string | null;
  close_reason: string | null;
}

/**
 * Resolve escalations about a PR that just closed and settle its deferred
 * PR-driven runs, whose retry can no longer come (best-effort, never throws).
 *
 * @param db - Queue DB holding the registry, notifications and runs
 * @param query - Selects the closed row's `web_url` and `close_reason`
 * @param params - Bound parameters for `query`
 * @param fallbackUrl - PR URL to use when the row cannot be read
 */
export function settleClosedAgentPr(
  db: Database,
  query: string,
  params: Array<string | number>,
  fallbackUrl?: string,
): void {
  const row = readClosedPr(db, query, params);
  const url = row?.web_url ?? fallbackUrl;
  if (!url) return;
  try {
    notifyPrClosed(db, url);
  } catch (error) {
    console.warn(`⚠️  Notification (pr-closed) failed: ${(error as Error).message}`);
  }
  try {
    abandonDeferredPrRuns(db, { prUrl: url }, closedPrReason(row?.close_reason));
  } catch (error) {
    console.warn(`⚠️  Could not settle deferred runs for ${url}: ${(error as Error).message}`);
  }
}

function readClosedPr(
  db: Database,
  query: string,
  params: Array<string | number>,
): ClosedAgentPrRow | null {
  try {
    return db.query(query).get(...params) as ClosedAgentPrRow | null;
  } catch (error) {
    console.warn(`⚠️  Could not read the closed PR's record: ${(error as Error).message}`);
    return null;
  }
}
