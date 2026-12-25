import type { Database } from "bun:sqlite";
import { SQLiteError } from "bun:sqlite";

/** Default wait before a contended SQLite write fails with `SQLITE_BUSY`. */
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;

/** Pause between attempts to switch a contended database to WAL. */
const WAL_RETRY_DELAY_MS = 5;

/**
 * Configure one connection to the shared worker state database.
 *
 * `busy_timeout` is connection-local, so every reader and writer needs it.
 * WAL is persistent database state and is initialized only by writable
 * connections: readonly dashboard connections must never try to mutate the
 * database's journal mode. `synchronous` is also connection-local and only
 * affects writes performed by this connection.
 *
 * @param db - Newly opened SQLite connection
 * @param options - Whether the connection was opened readonly
 */
export function configureSqliteConnection(
  db: Database,
  options: { readonly?: boolean } = {},
): void {
  db.run(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  if (options.readonly) {
    return;
  }
  enableWal(db);
  db.run("PRAGMA synchronous = NORMAL");
}

/**
 * Switch the database to WAL, waiting for other processes that open the same
 * new file. The switch upgrades a read lock to a write lock, and SQLite fails
 * that at once with `SQLITE_BUSY`, without applying `busy_timeout`. Once the
 * database is in WAL mode, the pragma no longer needs the lock.
 */
function enableWal(db: Database): void {
  const deadline = Date.now() + SQLITE_BUSY_TIMEOUT_MS;
  while (true) {
    try {
      db.run("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
    }
    Bun.sleepSync(WAL_RETRY_DELAY_MS);
  }
}

/** Whether another connection's lock caused `error` (`SQLITE_BUSY` or an extended code of it). */
function isBusyError(error: unknown): boolean {
  return error instanceof SQLiteError && (error.code?.startsWith("SQLITE_BUSY") ?? false);
}

/**
 * Add a column a database created by an older version lacks.
 *
 * Several processes open the shared state database at once, so another one can
 * add the column between the check and the `ALTER TABLE`. SQLite then reports a
 * duplicate column, which means the migration already applied. Every other
 * error surfaces. An up-to-date table is only read, never locked for writing.
 * The check must stay: it also refreshes this connection's cached schema, and
 * a stale one can make SQLite report a duplicate that is not there.
 *
 * A column that needs a backfill must be added together with it in one
 * immediate transaction that checks for the column again.
 *
 * @param db - Writable connection
 * @param table - Existing table
 * @param definition - Column name followed by its type and constraints
 */
export function addColumn(db: Database, table: string, definition: string): void {
  addColumns(db, table, [definition]);
}

/** {@link addColumn} for several columns, reading the table's column list once. */
export function addColumns(db: Database, table: string, definitions: readonly string[]): void {
  const existing = columnNames(db, table);
  for (const definition of definitions) {
    if (existing.has(definition.split(" ", 1)[0])) continue;
    try {
      db.run(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
    } catch (error) {
      if (!/duplicate column name/i.test(String(error))) throw error;
    }
  }
}

/** Whether `table` currently has `column`, including one another process just added. */
export function hasColumn(db: Database, table: string, column: string): boolean {
  return columnNames(db, table).has(column);
}

function columnNames(db: Database, table: string): Set<string> {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(columns.map((column) => column.name));
}
