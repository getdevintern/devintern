/**
 * State-write guard — keeps code that merely imports DevIntern modules (agent
 * scratch scripts, ad-hoc tests) out of the live worker's state database.
 *
 * Agent harnesses, verification commands, and hooks inherit the worker's
 * environment, `WEBHOOK_QUEUE_DB` included, so the path alone cannot tell a
 * real command from a script exercising a pipeline with mocked clients.
 *
 * - A DevIntern entry point calls {@link claimStateWrites}. It may write
 *   anywhere, and records each database it opens in
 *   {@link OWNED_STATE_DBS_ENV}, which its descendants inherit.
 * - Any other process may not write to a recorded database, nor to the default
 *   `~/.devintern` one. Other paths (a test's temp database) stay writable.
 *
 * This prevents accidents; it is not a security boundary.
 */
import { realpathSync } from "fs";
import { homedir } from "os";
import { basename, delimiter, dirname, join, resolve } from "path";

import { workspaceDbPath } from "../workspace/paths";

/** Databases owned by DevIntern ancestors of this process (path-delimiter list). */
export const OWNED_STATE_DBS_ENV = "DEVINTERN_OWNED_STATE_DBS";

let claimed = false;

/** Mark this process as the worker or an intentional CLI command. Entry points only. */
export function claimStateWrites(): void {
  claimed = true;
}

/** Resolve symlinks in the existing part of a path; the file may not exist yet. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
}

/**
 * Call before opening a state database for writing.
 *
 * @param dbPath - Database about to be opened
 * @throws When this process is not a DevIntern entry point and the database is live
 */
export function assertStateDbWritable(dbPath: string): void {
  const target = canonicalPath(dbPath);
  const owned = (process.env[OWNED_STATE_DBS_ENV] ?? "").split(delimiter).filter(Boolean);

  if (claimed) {
    if (!owned.includes(target)) {
      process.env[OWNED_STATE_DBS_ENV] = [...owned, target].join(delimiter);
    }
    return;
  }

  const defaultDb = canonicalPath(workspaceDbPath(join(homedir(), ".devintern")));
  if (target === defaultDb || owned.includes(target)) {
    throw new Error(
      `Refusing to write to the live DevIntern state database ${target}: this process is not ` +
        "a devintern command. Scripts and tests must set WEBHOOK_QUEUE_DB to a temporary file.",
    );
  }
}
