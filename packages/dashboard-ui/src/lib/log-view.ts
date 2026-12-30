/**
 * Client-side helpers for the Logs view: search matching over the entries
 * already served by `/api/logs` (the server bounds the window; searching here
 * never refetches) and empty-state copy. Pure, for unit testing.
 */

import type { LogEntry, WorkerLogLevel } from "@/lib/api";

/** Case-insensitive substring match over the rendered line; empty query matches all. */
export function matchesQuery(entry: Pick<LogEntry, "message">, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return true;
  }
  return entry.message.toLowerCase().includes(query);
}

/**
 * Empty-state copy for the Logs view; a level filter is always named, and
 * `unread` says the capture files were only read in part.
 */
export function emptyLogsCopy(
  level: WorkerLogLevel | "all",
  query: string,
  unread = false,
): { title: string; body: string } {
  const copy = readLogsCopy(level, query);
  return unread ? { ...copy, body: `Older entries were not read. ${copy.body}` } : copy;
}

function readLogsCopy(
  level: WorkerLogLevel | "all",
  query: string,
): { title: string; body: string } {
  const noun =
    level === "all" ? "entries" : { info: "info lines", warn: "warnings", error: "errors" }[level];
  if (query.trim()) {
    return {
      title: `No matching ${noun}`,
      body:
        level === "all"
          ? "Try a different search."
          : `No ${noun} match the search. Try a different search, or switch the level filter back to All.`,
    };
  }
  if (level === "all") {
    return {
      title: "No log entries in this window",
      body: "Log lines appear here as the worker runs.",
    };
  }
  return { title: `No ${noun} in the recent log`, body: "Switch to All to see the other lines." };
}
