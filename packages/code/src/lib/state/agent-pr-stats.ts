/** Reads of the `agent_prs` registry behind the dashboard stats. */

import type { Database } from "bun:sqlite";

import { isPrRef } from "./pr-ref";
import { readColumnNames } from "./worker-state-schema";

/** A merged agent PR; `mergedAt` is null when it merged before merge times were recorded. */
export interface MergedAgentPr {
  repo: string;
  prNumber: number;
  mergedAt: number | null;
}

/** How a PR stands. `unknown`: closed, but nothing recorded whether it merged. */
export type AgentPrOutcome = "open" | "merged" | "closed" | "unknown";

/** One agent PR as the stats by implementation model need it. */
export interface AgentPrStatsRow {
  repo: string;
  prNumber: number;
  webUrl?: string;
  branch?: string;
  taskKey?: string;
  openedAt: number;
  outcome: AgentPrOutcome;
  mergedAt?: number;
  /** Lines added plus removed; absent when never recorded. */
  changedLines?: number;
}

/** Largest value `Date` accepts. */
const MAX_EPOCH_MS = 8.64e15;

/** See `WorkerState.listMergedAgentPrMerges`. */
export function listMergedAgentPrMerges(db: Database): MergedAgentPr[] {
  const columns = readColumnNames(db, "agent_prs");
  if (!columns.includes("merged_at")) return [];
  // Host merge time is authoritative; the worker clock is the fallback.
  const mergedAt = columns.includes("host_merged_at")
    ? "COALESCE(host_merged_at, merged_at)"
    : "merged_at";
  // `close_reason` identifies legacy rows merged before their timestamp was
  // written; without the column only timestamped merges are known.
  const where = columns.includes("close_reason")
    ? "(close_reason = 'merged' OR merged_at IS NOT NULL)"
    : "merged_at IS NOT NULL";
  const rows = db
    .query(
      `SELECT repo, pr_number, ${mergedAt} AS merged_at FROM agent_prs
       WHERE state = 'closed' AND ${where}`,
    )
    .all() as { repo: unknown; pr_number: unknown; merged_at: number | null }[];
  // SQLite does not enforce column types: skip a corrupted row (like
  // `parseAgentPrRows`) rather than let it throw in the stats computation.
  return rows.flatMap((row) =>
    isPrRef(row) ? [{ repo: row.repo, prNumber: row.pr_number, mergedAt: row.merged_at }] : [],
  );
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= MAX_EPOCH_MS;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function outcomeOf(row: Record<string, unknown>): AgentPrOutcome {
  if (row.state === "open") return "open";
  if (row.close_reason === "merged" || isTime(row.merged_at)) return "merged";
  return row.close_reason === "closed" ? "closed" : "unknown";
}

/**
 * Agent PRs opened at or after `since` (epoch ms), oldest first. A corrupted
 * row is skipped; columns an older read-only database lacks read as unknown.
 */
export function listAgentPrStatsRows(db: Database, since: number): AgentPrStatsRow[] {
  const rows = db
    .query("SELECT * FROM agent_prs WHERE created_at >= ? ORDER BY created_at, repo, pr_number")
    .all(since) as (Record<string, unknown> & { repo: unknown; pr_number: unknown })[];
  return rows.flatMap((row): AgentPrStatsRow[] => {
    if (!isPrRef(row) || !isTime(row.created_at)) return [];
    const outcome = outcomeOf(row);
    const mergedAt = [row.host_merged_at, row.merged_at].find(isTime);
    const lines = row.changed_lines;
    return [
      {
        repo: row.repo,
        prNumber: row.pr_number,
        webUrl: text(row.web_url),
        branch: text(row.branch),
        taskKey: text(row.task_key),
        openedAt: row.created_at,
        outcome,
        ...(outcome === "merged" && mergedAt !== undefined ? { mergedAt } : {}),
        ...(typeof lines === "number" && lines >= 0 ? { changedLines: lines } : {}),
      },
    ];
  });
}

/** How each of these PRs stands, by its web URL. A PR the registry does not hold is not in the result. */
export function prOutcomesByUrl(
  db: Database,
  urls: readonly string[],
): Map<string, AgentPrOutcome> {
  const rows = db
    .query("SELECT * FROM agent_prs WHERE web_url IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify(urls)) as Record<string, unknown>[];
  return new Map(
    rows.flatMap((row): [string, AgentPrOutcome][] => {
      const url = text(row.web_url);
      return url ? [[url, outcomeOf(row)]] : [];
    }),
  );
}

/** Which of these PRs merged, by their web URL. */
export function listMergedPrUrls(db: Database, urls: readonly string[]): Set<string> {
  return mergedUrls(prOutcomesByUrl(db, urls));
}

/** The merged ones among {@link prOutcomesByUrl}. */
export function mergedUrls(outcomes: ReadonlyMap<string, AgentPrOutcome>): Set<string> {
  return new Set([...outcomes].flatMap(([url, outcome]) => (outcome === "merged" ? [url] : [])));
}
