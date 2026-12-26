import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { configureSqliteConnection, SQLITE_BUSY_TIMEOUT_MS } from "../src/lib/state/sqlite";

describe("configureSqliteConnection", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enables WAL and NORMAL synchronous mode for writable connections", () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-sqlite-"));
    tempDirs.push(dir);
    const db = new Database(join(dir, "state.db"));
    try {
      configureSqliteConnection(db);

      expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
      expect(db.query("PRAGMA busy_timeout").get()).toEqual({
        timeout: SQLITE_BUSY_TIMEOUT_MS,
      });
    } finally {
      db.close();
    }
  });

  test("configures readonly connections without trying to change database state", () => {
    const dir = mkdtempSync(join(tmpdir(), "devintern-sqlite-readonly-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.db");
    const writer = new Database(dbPath);
    configureSqliteConnection(writer);
    writer.run("CREATE TABLE state (id INTEGER PRIMARY KEY)");
    writer.close();

    const reader = new Database(dbPath, { readonly: true });
    try {
      configureSqliteConnection(reader, { readonly: true });
      expect(reader.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(reader.query("PRAGMA busy_timeout").get()).toEqual({
        timeout: SQLITE_BUSY_TIMEOUT_MS,
      });
    } finally {
      reader.close();
    }
  });

  /** Two connections to a new database that `holder` keeps locked for writing. */
  function openLocked(): { db: Database; holder: Database } {
    const dir = mkdtempSync(join(tmpdir(), "devintern-sqlite-locked-"));
    tempDirs.push(dir);
    const holder = new Database(join(dir, "state.db"));
    holder.run("CREATE TABLE state (id INTEGER PRIMARY KEY)");
    holder.run("BEGIN IMMEDIATE");
    return { db: new Database(join(dir, "state.db")), holder };
  }

  /** Replace how `db` runs the switch to WAL; returns the number of attempts so far. */
  function onWalSwitch(db: Database, act: (runSwitch: () => void) => void): () => number {
    const run = db.run.bind(db);
    let attempts = 0;
    db.run = ((sql: string, ...rest: []) => {
      if (!sql.includes("journal_mode")) return run(sql, ...rest);
      attempts += 1;
      return act(() => run(sql, ...rest));
    }) as typeof db.run;
    return () => attempts;
  }

  test("retries the switch to WAL while another connection holds the lock", () => {
    const { db, holder } = openLocked();
    try {
      const attempts = onWalSwitch(db, (runSwitch) => {
        try {
          runSwitch();
        } finally {
          if (holder.inTransaction) holder.run("ROLLBACK");
        }
      });

      configureSqliteConnection(db);

      expect(attempts()).toBe(2);
      expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    } finally {
      db.close();
      holder.close();
    }
  });

  test("gives up on the switch to WAL once the busy timeout has passed", () => {
    const { db, holder } = openLocked();
    let now = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      const attempts = onWalSwitch(db, (runSwitch) => {
        now += SQLITE_BUSY_TIMEOUT_MS / 2;
        runSwitch();
      });

      expect(() => configureSqliteConnection(db)).toThrow("database is locked");
      expect(attempts()).toBe(2);
    } finally {
      clock.mockRestore();
      db.close();
      holder.close();
    }
  });

  test("does not retry other errors from the switch to WAL", () => {
    const db = new Database(":memory:");
    try {
      const attempts = onWalSwitch(db, () => {
        throw new Error("disk I/O error");
      });

      expect(() => configureSqliteConnection(db)).toThrow("disk I/O error");
      expect(attempts()).toBe(1);
    } finally {
      db.close();
    }
  });
});
