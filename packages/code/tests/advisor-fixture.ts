/** A seeded workspace database for the advisor tests. */

import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { AdvisorCheck, CheckResult } from "../src/lib/advisor/check";
import { AdvisorData, readAdvisorSchedules } from "../src/lib/advisor/data";
import type { AdvisorTarget } from "../src/lib/advisor/evaluate";
import { AutomationStateStore } from "../src/lib/automation/state";
import { RunStore } from "../src/lib/state/run-recorder";
import { initInjectedTaskSchema } from "../src/lib/state/injected-tasks-schema";
import { workspaceDbPath, workspaceStateDir } from "../src/lib/workspace/paths";

/** 12:00 UTC, away from the crons used below. */
export const NOW = Date.UTC(2026, 10, 20, 12);
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const ADVISOR_TOML = `
[defaults]
tracker = "markdown"

[[repos]]
name = "web"
remote = "https://github.com/acme/web.git"

[[automations]]
id = "retro"
enabled = true
interval = "6h"
repo = "web"
prompt = "Review yesterday's runs."

[[automations]]
id = "off"
enabled = false
interval = "6h"
repo = "web"
prompt = "Disabled."
`;

export interface SeedRun {
  origin?: string;
  status?: string;
  /** How long before {@link NOW} the run started. */
  ago?: number;
  task_key?: string;
  repo?: string;
  pr_number?: number;
  pr_url?: string;
  automation_id?: string;
  outcome_reason?: string;
  outcome_class?: string;
  failure_stage?: string;
  clean_stop?: number;
  trial?: number;
  trial_schedule?: string;
}

export class AdvisorFixture {
  readonly workspaceDir = mkdtempSync(join(tmpdir(), "advisor-"));
  readonly dbPath = workspaceDbPath(this.workspaceDir);
  readonly db: Database;

  constructor(toml = ADVISOR_TOML) {
    writeFileSync(join(this.workspaceDir, "workspace.toml"), toml);
    mkdirSync(workspaceStateDir(this.workspaceDir), { recursive: true });
    // Create every table the way the worker does.
    new RunStore(this.dbPath).close();
    new AutomationStateStore(this.dbPath).close();
    this.db = new Database(this.dbPath);
    initInjectedTaskSchema(this.db);
  }

  get target(): AdvisorTarget {
    return { dbPath: this.dbPath, workspaceDir: this.workspaceDir, now: NOW };
  }

  insert(table: string, row: Record<string, string | number | null>): number {
    const names = Object.keys(row);
    const sql = `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`;
    return Number(this.db.query(sql).run(...Object.values(row)).lastInsertRowid);
  }

  /** Insert a settled run; later calls are newer runs (ids decide the order). */
  run({ ago = HOUR, origin = "task", status = "succeeded", ...rest }: SeedRun = {}): number {
    const startedAt = NOW - ago;
    return this.insert("runs", {
      origin,
      status,
      started_at: startedAt,
      ...(status === "in_progress" ? {} : { finished_at: startedAt + 60_000 }),
      ...rest,
    });
  }

  runs(count: number, seed: SeedRun | ((index: number) => SeedRun)): number[] {
    return Array.from({ length: count }, (_, index) =>
      this.run(typeof seed === "function" ? seed(index) : seed),
    );
  }

  /** Register the `retro` automation's schedule, known for 20 days by default. */
  schedule(row: Record<string, string | number | null> = {}): void {
    this.insert("automation_schedules", {
      automation_id: "retro",
      schedule_spec: "interval:6h",
      next_due_at: NOW + HOUR,
      registered_at: NOW - 20 * DAY,
      ...row,
    });
  }

  check(check: AdvisorCheck): CheckResult {
    return check.run(new AdvisorData(this.db, NOW, readAdvisorSchedules(this.workspaceDir)));
  }

  /** Keys the check reports; a skip fails the test. */
  keys(check: AdvisorCheck): string[] {
    const result = this.check(check);
    if ("skipped" in result) throw new Error(`${check.id} was skipped: ${result.skipped}`);
    return result.findings.map((finding) => finding.key);
  }

  dispose(): void {
    this.db.close();
    rmSync(this.workspaceDir, { recursive: true, force: true });
  }
}
