/**
 * Quiet refreshes of `work_spawned` rollups: the PRs of delegated tasks merge
 * and close long after the runs that opened them settled. A refresh only
 * rewrites the progress text; the row is not marked unread, moved, or
 * delivered again.
 */

import type { Database } from "bun:sqlite";

import { NotificationEmitter, safely } from "./emitter";
import { delegatingRunId, readRun, syncWorkSpawned, toRunFacts } from "./run-rules";
import { hasTable } from "./store";

function refreshParents(db: Database, parentIds: Iterable<number>): void {
  const emitter = new NotificationEmitter(db);
  for (const parentId of parentIds) {
    // One unreadable parent must not keep the others stale.
    safely("work-spawned-refresh", () => {
      const parent = readRun(db, parentId);
      if (parent) syncWorkSpawned(emitter, db, parent, { mode: "refresh" });
    });
  }
}

/**
 * Refresh the rollups of the runs whose delegated tasks opened a PR
 * (best-effort, never throws).
 *
 * @param db - Writable workspace DB connection
 * @param prUrl - Web URL of the PR that merged or closed
 */
export function refreshWorkSpawnedForPr(db: Database, prUrl: string): void {
  safely("work-spawned-refresh", () => {
    if (!hasTable(db, "runs")) return;
    const parentIds = new Set<number>();
    const rows = db
      .query("SELECT * FROM runs WHERE pr_url = ? AND task_key IS NOT NULL")
      .all(prUrl);
    for (const row of rows) {
      const child = toRunFacts(row);
      const parentId = child ? delegatingRunId(db, child) : undefined;
      if (parentId !== undefined) parentIds.add(parentId);
    }
    if (parentIds.size > 0) refreshParents(db, parentIds);
  });
}

/**
 * Refresh every open rollup: corrects rows written before rollups followed
 * their PRs, and any whose refresh on close was missed (best-effort, never
 * throws).
 *
 * @param db - Writable workspace DB connection
 */
export function refreshOpenWorkSpawned(db: Database): void {
  safely("work-spawned-refresh", () => {
    if (!hasTable(db, "notifications")) return;
    const rows = db
      .query(
        `SELECT run_id FROM notifications
         WHERE kind = 'work_spawned' AND resolved_at IS NULL AND run_id IS NOT NULL`,
      )
      .all() as Array<{ run_id: number }>;
    if (rows.length > 0)
      refreshParents(
        db,
        rows.map((row) => row.run_id),
      );
  });
}
