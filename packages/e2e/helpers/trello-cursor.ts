/**
 * The worker's persisted Trello poll cursor. After new board actions it holds
 * the newest action id plus an open rescan window (15 minutes by default, see
 * `createTrelloChangeDetector`); tests age that window instead of waiting.
 */

import { Database } from "bun:sqlite";
import type { WorkerFixture } from "./worker";

const SOURCE = "trello";

/** Newest board action id in a stored cursor, with or without an open window. */
export function trelloCursorActionId(cursor: string | undefined): string | undefined {
  if (!cursor?.startsWith("{")) return cursor;
  return (JSON.parse(cursor) as { actionId: string }).actionId;
}

/** Move the open window's start into the past; the next tick runs its last search. */
function expireWindow(worker: WorkerFixture, cursor: string): void {
  const expired = JSON.stringify({ ...JSON.parse(cursor), openedAt: 0 });
  const db = new Database(worker.dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("UPDATE cursors SET cursor_value = ? WHERE source = ? AND cursor_value = ?", [
      expired,
      SOURCE,
      cursor,
    ]);
  } finally {
    db.close();
  }
}

/**
 * Wait until the worker has consumed `actionId`, end its rescan window, and
 * wait for the last search to succeed, leaving the bare action id.
 */
export async function closeTrelloRescanWindow(
  worker: WorkerFixture,
  actionId: string | undefined,
): Promise<void> {
  await worker.waitFor(
    `the Trello rescan window to close at action ${actionId}`,
    () => {
      const cursor = worker.pollCursor(SOURCE);
      if (cursor === actionId) return true;
      if (cursor?.startsWith("{") && trelloCursorActionId(cursor) === actionId) {
        expireWindow(worker, cursor);
      }
      return undefined;
    },
    20_000,
  );
}
