/**
 * Runs that may have worked on a pull request, and the agent calls and
 * verification rounds of a set of runs, for the stats by implementation model.
 */

import type { AgentStreamUsage } from "@devintern/agent-harness";
import type { Database } from "bun:sqlite";

import { optionalNumber, optionalString, parseRowObject, requireNumber } from "./row-parse";
import type { RowRecord } from "./row-parse";
import { cacheWriteSql } from "./run-agent-usage";
import { notTrialSql } from "./run-trial";

const CONTEXT = "pull request work";

/** A run that names a pull request or a task. */
export interface PrWorkRun {
  id: number;
  origin: string;
  status: string;
  startedAt: number;
  harness?: string;
  repo?: string;
  team?: string;
  branch?: string;
  taskKey?: string;
  prNumber?: number;
  prUrl?: string;
}

/** One agent process of a run. */
export interface PrWorkCall {
  step: string;
  harness: string;
  model?: string;
  /** False while the process still works. */
  finished: boolean;
  /** Absent while the process still works. */
  durationMs?: number;
  /** Absent when the harness reported no counts. */
  usage?: AgentStreamUsage;
}

/** What the agents of one run did. */
export interface PrWork {
  /** In the order they started. */
  calls: PrWorkCall[];
  /** Verification passes that reached a verdict. */
  verifyRounds: number;
  /** Verdict of the first of those passes; absent without one. */
  firstVerifyApproved?: boolean;
}

function toRun(value: unknown): PrWorkRun {
  const row = parseRowObject(value, CONTEXT);
  const text = (column: string) => optionalString(row, column, CONTEXT) || undefined;
  return {
    id: requireNumber(row, "id", CONTEXT),
    origin: text("origin") ?? "",
    status: text("status") ?? "",
    startedAt: requireNumber(row, "started_at", CONTEXT),
    harness: text("harness"),
    repo: text("repo"),
    team: text("team"),
    branch: text("branch"),
    taskKey: text("task_key"),
    prNumber: optionalNumber(row, "pr_number", CONTEXT),
    prUrl: text("pr_url"),
  };
}

function toCall(row: RowRecord): PrWorkCall {
  const counts = {
    inputTokens: optionalNumber(row, "input_tokens", CONTEXT),
    outputTokens: optionalNumber(row, "output_tokens", CONTEXT),
    cachedInputTokens: optionalNumber(row, "cached_input_tokens", CONTEXT),
    cacheWriteTokens: optionalNumber(row, "cache_write_tokens", CONTEXT),
    reasoningTokens: optionalNumber(row, "reasoning_tokens", CONTEXT),
  };
  const reported = Object.entries(counts).filter(([, tokens]) => tokens !== undefined);
  const model = optionalString(row, "model", CONTEXT);
  const durationMs = optionalNumber(row, "duration_ms", CONTEXT);
  return {
    step: optionalString(row, "step", CONTEXT) ?? "other",
    harness: optionalString(row, "harness", CONTEXT) || "unknown",
    ...(model ? { model } : {}),
    finished: requireNumber(row, "finished", CONTEXT) === 1,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(reported.length > 0 ? { usage: Object.fromEntries(reported) } : {}),
  };
}

/** Reads on an open connection. */
export class RunPrWorkReader {
  constructor(private readonly db: Database) {}

  /** Every run that names a pull request or a task, oldest first; estimates never open one. */
  runs(): PrWorkRun[] {
    return this.db
      .query(
        `SELECT id, origin, status, started_at, harness, repo, team, branch, task_key, pr_number, pr_url
         FROM runs
         WHERE origin <> 'estimate'
           AND (pr_number IS NOT NULL OR pr_url IS NOT NULL OR task_key IS NOT NULL)
           AND ${notTrialSql(this.db)}
         ORDER BY started_at, id`,
      )
      .all()
      .map(toRun);
  }

  /**
   * Agent calls and verification rounds by run id. A run without either has no
   * entry, and so does every run of a database from before calls were recorded.
   */
  work(runIds: readonly number[]): Map<number, PrWork> {
    const byRun = new Map<number, PrWork>();
    const workOf = (row: RowRecord): PrWork => {
      const runId = requireNumber(row, "run_id", CONTEXT);
      const work = byRun.get(runId) ?? { calls: [], verifyRounds: 0 };
      byRun.set(runId, work);
      return work;
    };
    const ids = JSON.stringify(runIds);
    const cacheWrite = cacheWriteSql(this.db);
    const calls = cacheWrite
      ? this.db
          .query(
            `SELECT u.run_id, u.step, u.harness, u.model, u.input_tokens, u.output_tokens,
               u.cached_input_tokens, u.reasoning_tokens, ${cacheWrite} AS cache_write_tokens,
               (u.duration_ms IS NOT NULL OR r.finished_at IS NOT NULL) AS finished,
               COALESCE(u.duration_ms, MAX(0, r.finished_at - u.started_at)) AS duration_ms
             FROM run_agent_usage u JOIN runs r ON r.id = u.run_id
             WHERE u.run_id IN (SELECT value FROM json_each(?)) ORDER BY u.id`,
          )
          .all(ids)
      : [];
    for (const value of calls) {
      const row = parseRowObject(value, CONTEXT);
      workOf(row).calls.push(toCall(row));
    }
    for (const [runId, verdicts] of this.verifyVerdicts(runIds)) {
      const work = byRun.get(runId) ?? { calls: [], verifyRounds: 0 };
      work.verifyRounds = verdicts.rounds;
      work.firstVerifyApproved = verdicts.firstApproved;
      byRun.set(runId, work);
    }
    return byRun;
  }

  /** Verification passes that reached a verdict, by run id; a run without one has no entry. */
  verifyRounds(runIds: readonly number[]): Map<number, number> {
    return new Map(
      [...this.verifyVerdicts(runIds)].map(([runId, verdicts]) => [runId, verdicts.rounds]),
    );
  }

  /** Passes that reached a verdict and the verdict of the first, by run id. */
  private verifyVerdicts(
    runIds: readonly number[],
  ): Map<number, { rounds: number; firstApproved: boolean }> {
    const rows = this.db
      .query(
        // With a bare MIN(), SQLite reads the other columns from the row that has it.
        `SELECT run_id, COUNT(*) AS rounds, MIN(id),
           json_type(detail, '$.approved') = 'true' AS first_approved
         FROM run_stages
         WHERE stage = 'verify' AND run_id IN (SELECT value FROM json_each(?))
           AND CASE WHEN json_valid(detail) THEN json_type(detail, '$.approved') END
             IN ('true', 'false')
         GROUP BY run_id`,
      )
      .all(JSON.stringify(runIds));
    return new Map(
      rows.map((value) => {
        const row = parseRowObject(value, CONTEXT);
        return [
          requireNumber(row, "run_id", CONTEXT),
          {
            rounds: requireNumber(row, "rounds", CONTEXT),
            firstApproved: requireNumber(row, "first_approved", CONTEXT) === 1,
          },
        ];
      }),
    );
  }
}
