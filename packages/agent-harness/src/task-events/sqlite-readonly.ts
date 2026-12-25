/**
 * Read-only access to a SQLite database file, through the `node:sqlite` module
 * that Bun and Node.js 22.5 and later ship. Used to read the session store a
 * CLI keeps for itself (see `task-events/opencode.ts`).
 *
 * The module is looked up once with `process.getBuiltinModule` (Node.js 22.3
 * and later, and Bun), which opens the door to a synchronous lookup: a static
 * import would keep the harness package from loading under an older Node.js,
 * and a dynamic `import()` would resolve only after the synchronous readers
 * that need it have already run. Where the module does not exist, nothing is
 * read and counts stay unknown.
 */

import { existsSync } from "fs";

/** A database opened read-only. `query` returns every row of one statement. */
export interface SqliteReader {
  query<T>(sql: string, ...params: (string | number)[]): T[];
  close(): void;
}

interface Statement {
  all(...params: unknown[]): unknown[];
}

interface Database {
  prepare(sql: string): Statement;
  close(): void;
}

/** What this code uses of `node:sqlite`, whose types the package does not ship. */
interface SqliteModule {
  new (path: string, options: { readOnly: true; timeout: number }): Database;
}

/** How long a read waits for a lock another process holds, in milliseconds. */
const BUSY_TIMEOUT_MS = 1_500;

/** `node:sqlite` on this runtime; undefined where it does not exist or cannot be loaded. */
function loadSqlite(): SqliteModule | undefined {
  const load = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof load !== "function") return undefined;
  try {
    return (load("node:sqlite") as { DatabaseSync?: SqliteModule } | undefined)?.DatabaseSync;
  } catch {
    return undefined;
  }
}

/** Resolved once: whether the runtime has the module does not change. */
const Sqlite = loadSqlite();

/**
 * Open `path` without changing it. Undefined when the runtime has no SQLite
 * module, or the file is missing, unreadable or not a database.
 */
export function openReadonlySqlite(path: string): SqliteReader | undefined {
  if (!Sqlite || !existsSync(path)) return undefined;
  try {
    const db = new Sqlite(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    return {
      query: <T>(sql: string, ...params: (string | number)[]) =>
        db.prepare(sql).all(...params) as T[],
      close: () => db.close(),
    };
  } catch {
    return undefined;
  }
}
