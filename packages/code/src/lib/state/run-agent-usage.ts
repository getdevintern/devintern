/**
 * Model and token usage of each agent process a run started, one row per
 * process (every verify iteration, review pass, repair and failover attempt).
 *
 * Lives in the run-history database next to `runs`. Only names and counts are
 * stored. Counts are what the harness reported, in its own meaning; a count it
 * did not report is null, never zero.
 */

import type { AgentStreamUsage } from "@devintern/agent-harness";
import type { Database } from "bun:sqlite";

import { addColumn } from "./plan-supervision";
import {
  optionalNumber,
  optionalString,
  parseRowObject,
  requireEnum,
  requireNumber,
  requireString,
} from "./row-parse";

export const AGENT_USAGE_STEPS = [
  "feasibility",
  "plan-approval",
  "implement",
  "commit-fix",
  "verify",
  "verify-fix",
  "auto-review",
  "auto-review-fix",
  "ci-fix",
  "review-feedback",
  "conflict-resolution",
  "merge-review",
  "estimate",
  "other",
] as const;

/** What an agent process was started for. */
export type AgentUsageStep = (typeof AGENT_USAGE_STEPS)[number];

/** Usage of one agent process, as the read API returns it. */
export interface RunAgentUsage {
  runId: number;
  step: AgentUsageStep;
  harness: string;
  /** Configured model, else the one the harness reported; absent when neither is known. */
  model?: string;
  effort?: string;
  durationMs: number;
  /** Absent when the harness reported no counts. */
  usage?: AgentStreamUsage;
}

/** What is known when an agent process starts. */
export type StartedAgentUsage = Pick<
  RunAgentUsage,
  "runId" | "step" | "harness" | "model" | "effort"
>;

/** What is known once it ended. */
export type FinishedAgentUsage = Pick<RunAgentUsage, "model" | "durationMs" | "usage">;

/** Create the table (idempotent). */
export function initRunAgentUsageSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS run_agent_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      step TEXT NOT NULL,
      harness TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cached_input_tokens INTEGER,
      reasoning_tokens INTEGER,
      cache_write_tokens INTEGER
    )
  `);
  // Null on rows written before it was recorded: unknown, not zero.
  addColumn(db, "run_agent_usage", "cache_write_tokens INTEGER");
  db.run("CREATE INDEX IF NOT EXISTS idx_run_agent_usage_run_id ON run_agent_usage(run_id)");
}

/**
 * SQL for the cache-write count of a row aliased `u`, or undefined when the
 * database has no usage table. A database opened read-only may predate either.
 */
export function cacheWriteSql(db: Database): string | undefined {
  const columns = db
    .query("PRAGMA table_info(run_agent_usage)")
    .all()
    .map((column) => requireString(parseRowObject(column, "table_info"), "name", "table_info"));
  if (columns.length === 0) return undefined;
  return columns.includes("cache_write_tokens") ? "u.cache_write_tokens" : "NULL";
}

function toUsage(value: unknown): RunAgentUsage {
  const context = "run_agent_usage";
  const row = parseRowObject(value, context);
  const text = (column: string) => optionalString(row, column, context);
  const count = (column: string) => optionalNumber(row, column, context);
  const model = text("model");
  const effort = text("effort");
  const counts = {
    inputTokens: count("input_tokens"),
    outputTokens: count("output_tokens"),
    cachedInputTokens: count("cached_input_tokens"),
    cacheWriteTokens: count("cache_write_tokens"),
    reasoningTokens: count("reasoning_tokens"),
  };
  const reported = Object.entries(counts).filter(([, tokens]) => tokens !== undefined);
  return {
    runId: requireNumber(row, "run_id", context),
    step: requireEnum(AGENT_USAGE_STEPS, row.step, "step", context),
    harness: requireString(row, "harness", context),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    durationMs: requireNumber(row, "duration_ms", context),
    ...(reported.length > 0 ? { usage: Object.fromEntries(reported) } : {}),
  };
}

/** Reads and writes the table on an open connection. */
export class RunAgentUsageTable {
  constructor(private readonly db: Database) {}

  /**
   * Add the row of an agent process that just started. Written at the start so
   * a process tree killed outright still leaves one.
   *
   * @returns The row id, or undefined when the run does not exist
   */
  start(row: StartedAgentUsage, startedAt: number): number | undefined {
    const { runId, step, harness, model, effort } = row;
    const result = this.db
      .query(
        `INSERT INTO run_agent_usage (run_id, step, harness, model, effort, started_at)
         SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE id = ?)`,
      )
      .run(runId, step, harness, model ?? null, effort ?? null, startedAt, runId);
    return result.changes > 0 ? Number(result.lastInsertRowid) : undefined;
  }

  /** Complete a row once its process ended. A model set at the start is kept. */
  finish(id: number, end: FinishedAgentUsage): void {
    this.db
      .query(
        `UPDATE run_agent_usage SET model = COALESCE(model, ?), duration_ms = ?,
           input_tokens = ?, output_tokens = ?, cached_input_tokens = ?, reasoning_tokens = ?,
           cache_write_tokens = ?
         WHERE id = ?`,
      )
      .run(
        end.model ?? null,
        end.durationMs,
        end.usage?.inputTokens ?? null,
        end.usage?.outputTokens ?? null,
        end.usage?.cachedInputTokens ?? null,
        end.usage?.reasoningTokens ?? null,
        end.usage?.cacheWriteTokens ?? null,
        id,
      );
  }

  /**
   * Usage of a run's agent processes, in the order they started.
   *
   * A process still working is left out. One whose recording process was
   * killed counts until its run finished. A database from before the table
   * (opened read-only) has no rows.
   */
  list(runId: number): RunAgentUsage[] {
    const cacheWrite = cacheWriteSql(this.db);
    if (!cacheWrite) return [];
    return this.db
      .query(
        `SELECT u.run_id, u.step, u.harness, u.model, u.effort, u.input_tokens, u.output_tokens,
           u.cached_input_tokens, u.reasoning_tokens, ${cacheWrite} AS cache_write_tokens,
           COALESCE(u.duration_ms, MAX(0, r.finished_at - u.started_at)) AS duration_ms
         FROM run_agent_usage u JOIN runs r ON r.id = u.run_id
         WHERE u.run_id = ? AND (u.duration_ms IS NOT NULL OR r.finished_at IS NOT NULL)
         ORDER BY u.id`,
      )
      .all(runId)
      .map(toUsage);
  }

  /** Delete a run's rows, together with the run. */
  deleteRun(runId: number): void {
    this.db.run("DELETE FROM run_agent_usage WHERE run_id = ?", [runId]);
  }
}
