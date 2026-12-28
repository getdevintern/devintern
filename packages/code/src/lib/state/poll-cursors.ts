/**
 * Polling cursors: the persisted `cursors` row ({@link Cursor}) and the cursor
 * source keys the worker keeps per registered change request. Split out of
 * `worker-state.ts` (the store), which re-exports these.
 */

import type { Database } from "bun:sqlite";
import { optionalString, parseRowObject, requireNumber, requireString } from "./row-parse";

export interface Cursor {
  source: string;
  cursorValue: string;
  etag?: string;
  updatedAt: number;
}

/** Parse one `cursors` row read from SQLite into a {@link Cursor}. */
export function parseCursorRow(row: unknown): Cursor {
  const record = parseRowObject(row, "cursors row");
  return {
    source: requireString(record, "source", "cursors row"),
    cursorValue: requireString(record, "cursor_value", "cursors row"),
    etag: optionalString(record, "etag", "cursors row"),
    updatedAt: requireNumber(record, "updated_at", "cursors row"),
  };
}

/**
 * Poll-cursor kinds that are pure per-change ETag/state snapshots and are safe
 * to drop once the change closes. Losing one only causes an unconditional
 * refetch: CI-failure dedupe lives in the webhook queue's processed-events
 * table and the retry budget in `ci_fix_state`, never in these cursors.
 *
 * Deliberately excluded: `github:prcomments:<repo>#<n>` is a comment
 * high-water mark whose loss could replay already-handled comments.
 */
const PER_CHANGE_CURSOR_KINDS: Record<string, readonly string[]> = {
  // PR-state (reconciler/poller), reviews ETag, and the GitHub CI watcher.
  github: ["pr", "reviews", "cipr", "ciactions", "cistatus"],
  // GitLab CI watcher (namespace `gitlab`); GitLab review polling keeps no
  // per-MR cursors.
  gitlab: ["cipr", "ciactions", "cistatus"],
};

/**
 * Cursor sources the worker keeps per registered change request.
 *
 * GitHub keys use `<repo>#<n>`; the GitLab CI watcher keys use
 * `<instanceUrl>:<projectPath>#<iid>` (see `ciKey` in `gitlab-fleet-events.ts`).
 * Providers without per-change cursors return an empty list.
 */
export function perChangeCursorSources(change: {
  provider: string;
  instanceUrl: string;
  projectPath: string;
  number: number;
}): string[] {
  const kinds = PER_CHANGE_CURSOR_KINDS[change.provider] ?? [];
  const subject =
    change.provider === "gitlab"
      ? `${change.instanceUrl}:${change.projectPath}#${change.number}`
      : `${change.projectPath}#${change.number}`;
  return kinds.map((kind) => `${change.provider}:${kind}:${subject}`);
}

/**
 * Delete the cursor rows of the given sources.
 *
 * @returns Number of cursor rows deleted
 */
export function deleteCursorSources(db: Database, sources: string[]): number {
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
 * Delete the per-change poll cursors of change requests whose `agent_prs` row
 * is closed, keeping any cursor an open row still uses.
 *
 * @returns Number of cursor rows deleted
 */
export function pruneClosedChangeRequestCursors(db: Database): number {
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
