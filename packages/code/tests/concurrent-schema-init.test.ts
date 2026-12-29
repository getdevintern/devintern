import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AutomationStateStore } from "../src/lib/automation/state";
import { DeliveryStateStore } from "../src/lib/notifications/delivery/state";
import { AgentSessionStore } from "../src/lib/state/agent-sessions";
import { RunRetryAuditStore, ScheduledRetryStore } from "../src/lib/state/run-retry";
import { initRunsSchema } from "../src/lib/state/run-schema";
import { RunStore } from "../src/lib/state/run-store";
import { addColumn, configureSqliteConnection } from "../src/lib/state/sqlite";
import { WebhookQueue } from "../src/lib/state/webhook-queue";
import { WorkerState } from "../src/lib/state/worker-state";
import { initWorkerStateSchema } from "../src/lib/state/worker-state-schema";
import { ArtifactStore } from "../src/lib/artifacts/store";
import { RoutingSkipStore } from "../src/lib/workspace/state";

const PROCESSES = 6;
const CHILD = join(import.meta.dir, "helpers/open-state-schema.ts");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "devintern-schema-init-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function columnsOf(db: Database, table: string): string[] {
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((row) => row.name).sort();
}

/** Every table's columns, by table name. */
function schemaOf(db: Database): Record<string, string[]> {
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").values();
  return Object.fromEntries(tables.map(([name]) => [name, columnsOf(db, String(name))]));
}

function withDb<T>(dbPath: string, action: (db: Database) => T): T {
  const db = new Database(dbPath);
  try {
    configureSqliteConnection(db);
    return action(db);
  } finally {
    db.close();
  }
}

function roundDirs(count: number): string[] {
  return Array.from({ length: count }, (_, round) => {
    const dir = join(root, `round-${round}`);
    mkdirSync(join(dir, "ready"), { recursive: true });
    return dir;
  });
}

/** Open every round's database from several processes at once; returns their errors. */
async function openTogether(target: string, dirs: string[]): Promise<string[]> {
  const children = Array.from({ length: PROCESSES }, (_, id) =>
    Bun.spawn([process.execPath, CHILD, target, String(PROCESSES), String(id), ...dirs], {
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  const results = await Promise.all(
    children.map(async (child) => {
      const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      return code === 0 ? [] : [stderr.trim() || `exit code ${code}`];
    }),
  );
  return results.flat();
}

/** Run `act` right before `db` executes the first statement containing `sql`. */
function beforeStatement(db: Database, sql: string, act: () => void): void {
  const run = db.run.bind(db);
  let fired = false;
  db.run = ((statement: string, ...rest: []) => {
    if (!fired && statement.includes(sql)) {
      fired = true;
      act();
    }
    return run(statement, ...rest);
  }) as typeof db.run;
}

/** Run `act` right before `db` starts its first transaction, after the unlocked check. */
function beforeTransaction(db: Database, act: () => void): void {
  const transaction = db.transaction.bind(db);
  let fired = false;
  db.transaction = ((body: () => void) => {
    if (!fired) {
      fired = true;
      act();
    }
    return transaction(body);
  }) as typeof db.transaction;
}

describe("several processes opening one state database", () => {
  // The real stores, so the switch of a new file to WAL is part of the race.
  test.each([
    { target: "runs", create: (dbPath: string) => new RunStore(dbPath).close() },
    { target: "worker-state", create: (dbPath: string) => new WorkerState(dbPath).close() },
    { target: "webhook-queue", create: (dbPath: string) => new WebhookQueue({ dbPath }).close() },
  ])(
    "a brand-new $target database",
    async ({ target, create }) => {
      const expected = join(root, "expected.db");
      create(expected);
      const complete = withDb(expected, schemaOf);
      const dirs = roundDirs(10);

      expect(await openTogether(target, dirs)).toEqual([]);

      for (const dir of dirs) {
        expect(withDb(join(dir, "queue.db"), schemaOf)).toEqual(complete);
      }
    },
    60_000,
  );

  test("an older runs database, with its outcome_class backfill", async () => {
    const dirs = roundDirs(4);
    let complete: string[] = [];
    for (const dir of dirs) {
      withDb(join(dir, "queue.db"), (db) => {
        initRunsSchema(db);
        complete = columnsOf(db, "runs");
        for (const column of ["outcome_class", "model_rule", "model_choice", "model_split"]) {
          db.run(`ALTER TABLE runs DROP COLUMN ${column}`);
        }
        db.run(`INSERT INTO runs (origin, status, started_at)
                VALUES ('auto_merge', 'escalated', 1), ('task', 'escalated', 1)`);
      });
    }

    expect(await openTogether("runs", dirs)).toEqual([]);

    for (const dir of dirs) {
      withDb(join(dir, "queue.db"), (db) => {
        expect(columnsOf(db, "runs")).toEqual(complete);
        expect(db.query("SELECT outcome_class FROM runs ORDER BY id").values()).toEqual([
          ["review_hold"],
          [null],
        ]);
      });
    }
  }, 60_000);

  // Every other store that adds columns to a table an older version created.
  const stores: Array<{
    target: string;
    create: (dbPath: string) => void;
    dropped: Record<string, string[]>;
  }> = [
    {
      target: "worker-state",
      create: (dbPath) => new WorkerState(dbPath).close(),
      dropped: {
        ci_fix_state: ["rerun_sha", "rerun_accepted", "base_hold"],
        actioned_tasks: ["verified", "pending", "transition_status"],
      },
    },
    {
      target: "webhook-queue",
      create: (dbPath) => new WebhookQueue({ dbPath }).close(),
      dropped: {
        webhook_events: ["delivery_source", "delivery_id"],
        base_sync_events: ["revivals", "revive_base_tip"],
      },
    },
    {
      target: "automations",
      create: (dbPath) => new AutomationStateStore(dbPath).close(),
      dropped: {
        automation_schedules: ["deferred_until", "deferred_harness", "last_started_at"],
        source_status: ["unreadable_streak"],
      },
    },
    {
      target: "agent-sessions",
      create: (dbPath) => new AgentSessionStore(dbPath).close(),
      dropped: { agent_sessions: ["context", "plan"] },
    },
    {
      target: "retry-audit",
      create: (dbPath) =>
        new RunRetryAuditStore(dbPath).record({ runId: 1, actor: "test", action: "triggered" }),
      dropped: { run_retry_audit: ["queue_claim"] },
    },
    {
      target: "scheduled-retries",
      create: (dbPath) =>
        void new ScheduledRetryStore(dbPath).schedule({ taskKey: "T-1", actor: "test" }),
      dropped: { scheduled_retries: ["team", "repo", "queue_claim"] },
    },
    {
      target: "routing-skips",
      create: (dbPath) => new RoutingSkipStore(dbPath).close(),
      dropped: { routing_skips: ["team"] },
    },
    {
      target: "notifications",
      create: (dbPath) => withDb(dbPath, (db) => void new DeliveryStateStore(db)),
      dropped: { notification_delivery_channels: ["last_recap_day"] },
    },
    {
      target: "artifacts",
      create: (dbPath) => void new ArtifactStore(dbPath),
      dropped: { run_artifact_uploads: ["remote_id", "notice"] },
    },
  ];
  test.each(stores)(
    "an older $target database",
    async ({ target, create, dropped }) => {
      const dirs = roundDirs(6);
      const complete = new Map<string, string[]>();
      for (const dir of dirs) {
        const dbPath = join(dir, "queue.db");
        create(dbPath);
        withDb(dbPath, (db) => {
          db.run("DROP INDEX IF EXISTS idx_webhook_events_delivery");
          for (const [table, columns] of Object.entries(dropped)) {
            complete.set(table, columnsOf(db, table));
            for (const column of columns) db.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
          }
        });
      }

      expect(await openTogether(target, dirs)).toEqual([]);

      for (const dir of dirs) {
        withDb(join(dir, "queue.db"), (db) => {
          for (const [table, columns] of complete) expect(columnsOf(db, table)).toEqual(columns);
        });
      }
    },
    60_000,
  );
});

describe("losing a migration race", () => {
  let dbPath: string;
  let db: Database;
  let other: Database;

  beforeEach(() => {
    dbPath = join(root, "queue.db");
    new RunStore(dbPath).close();
    db = new Database(dbPath);
    other = new Database(dbPath);
    configureSqliteConnection(db);
    configureSqliteConnection(other);
  });

  afterEach(() => {
    db.close();
    other.close();
  });

  test("a column added between the check and the ALTER counts as migrated", () => {
    const complete = columnsOf(db, "runs");
    db.run("ALTER TABLE runs DROP COLUMN model_rule");
    db.run("ALTER TABLE runs DROP COLUMN model_split");
    let raced = false;
    beforeStatement(db, "ADD COLUMN model_rule", () => {
      // Reading first refreshes this connection's schema after the DROP above.
      expect(columnsOf(other, "runs")).not.toContain("model_rule");
      other.run("ALTER TABLE runs ADD COLUMN model_rule TEXT");
      raced = true;
    });

    initRunsSchema(db);

    expect(raced).toBe(true);
    expect(columnsOf(db, "runs")).toEqual(complete);
  });

  test.each([
    ["ci_fix_state", "rerun_accepted", "INTEGER NOT NULL DEFAULT 0"],
    ["actioned_tasks", "pending", "INTEGER NOT NULL DEFAULT 0"],
    ["agent_prs", "changed_lines", "INTEGER"],
  ])("worker state: %s.%s added by another process counts as migrated", (table, column, type) => {
    initWorkerStateSchema(db);
    const complete = columnsOf(db, table);
    db.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    let raced = false;
    beforeStatement(db, `ADD COLUMN ${column}`, () => {
      expect(columnsOf(other, table)).not.toContain(column);
      other.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      raced = true;
    });

    initWorkerStateSchema(db);

    expect(raced).toBe(true);
    expect(columnsOf(db, table)).toEqual(complete);
  });

  test("the outcome_class backfill is not repeated by the process that lost", () => {
    db.run("ALTER TABLE runs DROP COLUMN outcome_class");
    db.run("INSERT INTO runs (origin, status, started_at) VALUES ('auto_merge', 'escalated', 1)");
    beforeTransaction(db, () => {
      initRunsSchema(other);
      expect(other.query("SELECT outcome_class FROM runs").values()).toEqual([["review_hold"]]);
      other.run("UPDATE runs SET outcome_class = 'reclassified'");
    });

    initRunsSchema(db);

    expect(db.query("SELECT outcome_class FROM runs").values()).toEqual([["reclassified"]]);
  });

  test("a failed outcome_class backfill leaves the migration to the next open", () => {
    db.run("ALTER TABLE runs DROP COLUMN outcome_class");
    db.run("INSERT INTO runs (origin, status, started_at) VALUES ('auto_merge', 'escalated', 1)");
    beforeStatement(db, "UPDATE runs SET outcome_class", () => {
      throw new Error("disk full");
    });

    expect(() => initRunsSchema(db)).toThrow("disk full");
    expect(columnsOf(other, "runs")).not.toContain("outcome_class");

    initRunsSchema(other);
    expect(other.query("SELECT outcome_class FROM runs").values()).toEqual([["review_hold"]]);
  });

  test("an already migrated change-request registry is not rebuilt", () => {
    db.run(`CREATE TABLE agent_prs (
      repo TEXT NOT NULL, pr_number INTEGER NOT NULL, branch TEXT NOT NULL, task_key TEXT,
      state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    )`);
    db.run("INSERT INTO agent_prs VALUES ('acme/app', 7, 'feature/x', 'T-1', 'open', 1, 1)");
    beforeTransaction(db, () => {
      initWorkerStateSchema(other);
      other.run("UPDATE agent_prs SET state = 'closed', merged_at = 42");
    });

    initWorkerStateSchema(db);

    expect(db.query("SELECT pr_number, state, merged_at FROM agent_prs").values()).toEqual([
      [7, "closed", 42],
    ]);
  });

  test("other errors surface", () => {
    expect(() => addColumn(db, "no_such_table", "extra TEXT")).toThrow("no such table");
    expect(() => addColumn(db, "runs", "extra NOT A VALID DEFINITION (")).toThrow();
  });

  test("a current table is not locked for writing", () => {
    db.run("PRAGMA busy_timeout = 0");
    other.run("BEGIN IMMEDIATE");
    expect(() => addColumn(db, "runs", "model_rule TEXT")).not.toThrow();
    expect(() => addColumn(db, "runs", "extra TEXT")).toThrow("database is locked");
    other.run("ROLLBACK");
  });
});
