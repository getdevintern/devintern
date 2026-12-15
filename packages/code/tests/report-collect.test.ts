import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectDiagnostics, readLocalRunTitle } from "../src/lib/report/collect";

let workdir: string;
let previousDb: string | undefined;

beforeEach(() => {
  workdir = mkdtempSync(join(tmpdir(), "report-collect-"));
  previousDb = process.env.WEBHOOK_QUEUE_DB;
});

afterEach(() => {
  if (previousDb === undefined) delete process.env.WEBHOOK_QUEUE_DB;
  else process.env.WEBHOOK_QUEUE_DB = previousDb;
  rmSync(workdir, { recursive: true, force: true });
});

function createRunDb(taskKey: string, reason: string): string {
  const dir = join(workdir, ".devintern-code");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "queue.db");
  const db = new Database(path);
  db.run(`
    CREATE TABLE runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      origin TEXT NOT NULL,
      task_key TEXT,
      tracker TEXT,
      harness TEXT,
      status TEXT NOT NULL,
      outcome_reason TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    )
  `);
  db.run(`
    CREATE TABLE run_stages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      stage TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT,
      created_at INTEGER NOT NULL
    )
  `);
  db.run(
    `INSERT INTO runs (origin, task_key, tracker, harness, status, outcome_reason, started_at, finished_at)
     VALUES ('task', ?, 'jira', 'claude-code', 'escalated', ?, 1000, 2000)`,
    [taskKey, reason],
  );
  db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, created_at)
     VALUES (1, 'implementation', 'succeeded', 'implemented', 1100)`,
  );
  db.run(
    `INSERT INTO run_stages (run_id, stage, status, summary, created_at)
     VALUES (1, 'verify', 'escalated', ?, 1200)`,
    [reason],
  );
  db.close();
  return path;
}

describe("run diagnostics", () => {
  test("collects a failed run and redacts its task key by default", async () => {
    process.env.WEBHOOK_QUEUE_DB = createRunDb(
      "PROJ-123",
      "verify failed for PROJ-123 with ghp_abcdefghijklmnopqrstuvwxyz",
    );
    const collected = await collectDiagnostics({
      cwd: workdir,
      last: true,
      diagnostics: true,
      logs: false,
    });

    expect(collected.taskKey).toBe("PROJ-123");
    expect(collected.context?.run?.status).toBe("escalated");
    expect(collected.context?.run?.failedStep).toBe("verify");
    expect(collected.context?.run?.taskKey).toBeUndefined();
    const serialized = JSON.stringify(collected.context);
    expect(serialized).not.toContain("PROJ-123");
    expect(serialized).not.toContain("ghp_");
  });

  test("includes the task key only when identifiers are shared", async () => {
    process.env.WEBHOOK_QUEUE_DB = createRunDb("PROJ-456", "failed");
    const collected = await collectDiagnostics({
      cwd: workdir,
      last: true,
      diagnostics: true,
      logs: false,
      shareIdentifiers: true,
    });

    expect(collected.context?.run?.taskKey).toBe("PROJ-456");
    expect(collected.context?.run?.reason).toBe("failed");
  });
});

describe("log attachments", () => {
  const stamp = (ms: number, message: string): string => `${new Date(ms).toISOString()} ${message}`;

  test("prefers the attached run's lines and collapses repeats within the budget", async () => {
    // The fixture run spans 1s–2s after the epoch.
    const dbPath = createRunDb("PROJ-123", "verify failed");
    const hour = 60 * 60 * 1000;
    const logPath = join(workdir, "run.log");
    writeFileSync(
      logPath,
      [
        stamp(1500, "the failing step for PROJ-123"),
        ...Array.from({ length: 600 }, (_, i) => stamp(hour + i * 1000, `later line ${i}`)),
        ...Array.from({ length: 50 }, (_, i) => stamp(2 * hour + i * 1000, "heartbeat")),
        "",
      ].join("\n"),
    );
    const options = { cwd: workdir, runDbPath: dbPath, logPaths: [logPath], workerLogDirs: [] };

    const attached = await collectDiagnostics({ ...options, last: true });
    const log = attached.context!.logs![0]!;
    expect(log.text).toContain("the failing step for <task>");
    expect(log.text).toContain("… previous line repeated 49×");
    expect(log.text).toContain("later line 599");
    expect(log.lines).toBe(400);
    expect(log.truncated).toBe(true);

    const declined = await collectDiagnostics({ ...options, runId: 1, attachRun: false });
    expect(declined.context?.run).toBeUndefined();
    expect(declined.context!.logs![0]!.text).not.toContain("the failing step");
    expect(declined.taskKey).toBe("PROJ-123");
  });

  test("collapses repeated blocks in the worker capture", async () => {
    const block = ["worker starting", "loading workspace", "polling"];
    writeFileSync(
      join(workdir, "worker.stdout.log"),
      Array.from({ length: 80 }, (_, run) =>
        block.map((message, i) => stamp(run * 3_600_000 + i, message)),
      )
        .flat()
        .join("\n"),
    );

    const collected = await collectDiagnostics({
      cwd: workdir,
      runDbPath: join(workdir, "missing.db"),
      workerLogDirs: [workdir],
    });

    const log = collected.context!.logs![0]!;
    expect(log.source).toBe("worker.stdout.log");
    expect(log.lines).toBe(4);
    expect(log.text).toContain("… previous 3 lines repeated 79×");
  });
});

describe("local run title", () => {
  test("reads the title from the task description and stays out of the payload", async () => {
    const dbPath = createRunDb("PROJ-123", "verify failed");
    expect(readLocalRunTitle(1, dbPath)).toBeNull();

    const db = new Database(dbPath);
    db.run("ALTER TABLE runs ADD COLUMN task_description TEXT");
    db.run("UPDATE runs SET task_description = '# Secret roadmap item\n\nDetails'");
    db.close();

    expect(readLocalRunTitle(1, dbPath)).toBe("Secret roadmap item");
    const collected = await collectDiagnostics({
      cwd: workdir,
      runDbPath: dbPath,
      last: true,
      logs: false,
    });
    expect(JSON.stringify(collected)).not.toContain("Secret roadmap");
  });
});
