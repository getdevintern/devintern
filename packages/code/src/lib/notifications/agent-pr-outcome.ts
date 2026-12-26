/**
 * Where a PR stands according to the `agent_prs` registry, for the
 * `work_spawned` rollup. Reads the table directly (see `run-rules.ts`), so
 * the notification rules do not import the store that calls them.
 */

import type { Database } from "bun:sqlite";

import { optionalNumber, optionalString, parseRowObject } from "../state/row-parse";
import { readColumnNames } from "../state/worker-state-schema";

/**
 * `closed` is a PR that left the open state on a path that could not tell
 * whether it merged; the reconciler may record the reason later.
 */
export type AgentPrOutcome = "open" | "merged" | "closed_unmerged" | "closed";

const CONTEXT = "agent_prs outcome row";

/**
 * Look up a PR's recorded state.
 *
 * @param db - Any connection to the workspace queue DB
 * @param prUrl - Web URL of the PR
 * @returns The outcome, or undefined when the registry does not know the PR
 */
export function readAgentPrOutcome(db: Database, prUrl: string): AgentPrOutcome | undefined {
  // Empty for a missing table; a registry from before `web_url` cannot be matched.
  if (!readColumnNames(db, "agent_prs").includes("web_url")) return undefined;
  const raw = db
    .query("SELECT * FROM agent_prs WHERE web_url = ? ORDER BY updated_at DESC LIMIT 1")
    .get(prUrl);
  if (!raw) return undefined;
  const row = parseRowObject(raw, CONTEXT);
  if (row.state === "open") return "open";
  if (row.state !== "closed") return undefined;
  const reason = optionalString(row, "close_reason", CONTEXT);
  if (reason === "merged" || optionalNumber(row, "merged_at", CONTEXT) !== undefined) {
    return "merged";
  }
  return reason === "closed" ? "closed_unmerged" : "closed";
}
