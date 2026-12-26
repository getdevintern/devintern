/** Read access to the workspace database for the advisor. */

import { Database } from "bun:sqlite";

import { configureSqliteConnection } from "../state/sqlite";

/** Run `read` on a read-only connection. */
export function withReadDb<T>(dbPath: string, read: (db: Database) => T): T {
  const db = new Database(dbPath, { readonly: true });
  try {
    configureSqliteConnection(db, { readonly: true });
    return read(db);
  } finally {
    db.close();
  }
}
