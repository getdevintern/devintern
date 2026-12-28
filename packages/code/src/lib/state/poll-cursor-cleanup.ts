/**
 * Deletes polling cursors of change requests that no longer need them. Split
 * out of `worker-state.ts` (the store).
 */

import type { Database } from "bun:sqlite";

import { perChangeCursorSources } from "./poll-cursors";
import { parseRowObject, requireNumber, requireString } from "./row-parse";

/** Delete these cursor sources. Returns the number of rows deleted. */
export function deleteCursorSources(db: Database, sources: readonly string[]): number {
  let deleted = 0;
  // Chunk to stay well under SQLite's bound-parameter limit.
  for (let i = 0; i < sources.length; i += 500) {
    const chunk = sources.slice(i, i + 500);
    const placeholders = chunk.map(() => "?").join(", ");
    deleted += db.run(`DELETE FROM cursors WHERE source IN (${placeholders})`, chunk).changes;
  }
  return deleted;
}

/**
 * Delete the per-change cursors of change requests whose `agent_prs` row is
 * closed. Malformed rows are skipped. Returns the number of rows deleted.
 */
export function pruneClosedChangeCursors(db: Database): number {
  const rows = db
    .query(`SELECT provider, instance_url, project_path, change_number, state FROM agent_prs`)
    .all();
  const closed = new Set<string>();
  const open = new Set<string>();
  for (const row of rows) {
    let sources: string[];
    let state: unknown;
    try {
      const record = parseRowObject(row, "agent_prs cursor sweep row");
      state = record.state;
      sources = perChangeCursorSources({
        provider: requireString(record, "provider", "agent_prs cursor sweep row"),
        instanceUrl: requireString(record, "instance_url", "agent_prs cursor sweep row"),
        projectPath: requireString(record, "project_path", "agent_prs cursor sweep row"),
        number: requireNumber(record, "change_number", "agent_prs cursor sweep row"),
      });
    } catch {
      continue;
    }
    for (const source of sources) (state === "closed" ? closed : open).add(source);
  }
  // Never drop a key an open row still uses, whatever the other rows say.
  return deleteCursorSources(
    db,
    [...closed].filter((source) => !open.has(source)),
  );
}
