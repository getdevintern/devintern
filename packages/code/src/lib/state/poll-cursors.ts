/**
 * Polling cursors: the persisted `cursors` row ({@link Cursor}) and the cursor
 * source keys the worker keeps per registered change request. Split out of
 * `worker-state.ts` (the store), which re-exports these.
 */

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
