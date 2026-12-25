/**
 * Agent time and tokens by step, harness, and model, over the runs of a time
 * window or of one run (`run_agent_usage`, see `run-agent-usage.ts`).
 */

import type { AgentStreamUsage } from "@devintern/agent-harness";
import type { Database } from "bun:sqlite";

import {
  optionalNumber,
  optionalString,
  parseRowObject,
  requireEnum,
  requireNumber,
  requireString,
} from "./row-parse";
import { AGENT_USAGE_STEPS, cacheWriteSql } from "./run-agent-usage";
import type { AgentUsageStep } from "./run-agent-usage";

/** Verification passes of one group that reached a verdict. */
export interface VerifyPassCounts {
  total: number;
  approved: number;
}

/** Agent calls that share a step, harness, and model. */
export interface AgentUsageGroup {
  step: AgentUsageStep;
  harness: string;
  /** Absent when neither the settings nor the harness named one. */
  model?: string;
  calls: number;
  /** Calls whose harness reported tokens; `usage` covers only these. */
  callsWithTokens: number;
  /** Total agent time of all calls. */
  durationMs: number;
  /** Summed counts. Absent when no call reported any; so is a count none reported. */
  usage?: AgentStreamUsage;
  /**
   * `verify` only: passes matched to these calls. Absent when none matched, so
   * `total` can be lower than the number of passes that ran.
   */
  verifyPasses?: VerifyPassCounts;
}

/**
 * Tokens are never summed over groups: harnesses count cached input
 * differently, so only the call counts have a total.
 */
export interface AgentUsageBreakdown {
  calls: number;
  callsWithTokens: number;
  /** Most agent time first. */
  groups: AgentUsageGroup[];
}

/** One run, or every run that started at or after `since` (epoch ms). */
export type AgentUsageScope = { runId: number } | { since: number };

const CONTEXT = "run_agent_usage breakdown";

function groupKey(group: { harness: string; model?: string }): string {
  return JSON.stringify([group.harness, group.model ?? null]);
}

function toGroup(value: unknown): AgentUsageGroup {
  const row = parseRowObject(value, CONTEXT);
  const model = optionalString(row, "model", CONTEXT);
  const counts = {
    inputTokens: optionalNumber(row, "input_tokens", CONTEXT),
    outputTokens: optionalNumber(row, "output_tokens", CONTEXT),
    cachedInputTokens: optionalNumber(row, "cached_input_tokens", CONTEXT),
    cacheWriteTokens: optionalNumber(row, "cache_write_tokens", CONTEXT),
    reasoningTokens: optionalNumber(row, "reasoning_tokens", CONTEXT),
  };
  const reported = Object.entries(counts).filter(([, tokens]) => tokens !== undefined);
  return {
    step: requireEnum(AGENT_USAGE_STEPS, row.step, "step", CONTEXT),
    harness: requireString(row, "harness", CONTEXT),
    ...(model ? { model } : {}),
    calls: requireNumber(row, "calls", CONTEXT),
    callsWithTokens: requireNumber(row, "calls_with_tokens", CONTEXT),
    durationMs: requireNumber(row, "duration_ms", CONTEXT),
    ...(reported.length > 0 ? { usage: Object.fromEntries(reported) } : {}),
  };
}

/**
 * Verdicts of the verify passes, by the harness and model that gave them.
 *
 * A stage row and an agent row share no id. They belong together when the agent
 * started while the pass ran, which the stage's start and write times bound. A
 * pass is left out when that is not conclusive: it has no verdict (interrupted
 * or failed), no agent row, agent rows of several models, or an agent row that
 * also falls into another pass.
 */
function verifyPasses(
  db: Database,
  where: string,
  value: number,
): ReadonlyMap<string, VerifyPassCounts> {
  const matches = db
    .query(
      `SELECT s.id AS stage_id, u.id AS usage_id, u.harness, NULLIF(u.model, '') AS model,
         CASE WHEN json_valid(s.detail) THEN json_type(s.detail, '$.approved') END AS approved
       FROM run_stages s
         JOIN runs r ON r.id = s.run_id
         JOIN run_agent_usage u ON u.run_id = s.run_id AND u.step = 'verify'
           AND u.started_at BETWEEN s.started_at AND s.created_at
       WHERE s.stage = 'verify' AND ${where}`,
    )
    .all(value)
    .map((match) => {
      const row = parseRowObject(match, CONTEXT);
      return {
        stageId: requireNumber(row, "stage_id", CONTEXT),
        usageId: requireNumber(row, "usage_id", CONTEXT),
        key: groupKey({
          harness: requireString(row, "harness", CONTEXT),
          model: optionalString(row, "model", CONTEXT),
        }),
        approved: optionalString(row, "approved", CONTEXT),
      };
    });

  const passesPerCall = new Map<number, number>();
  for (const { usageId } of matches) {
    passesPerCall.set(usageId, (passesPerCall.get(usageId) ?? 0) + 1);
  }
  const passes = new Map<number, { key: string; approved: string | undefined; clear: boolean }>();
  for (const { stageId, usageId, key, approved } of matches) {
    const pass = passes.get(stageId) ?? { key, approved, clear: true };
    if (pass.key !== key || passesPerCall.get(usageId) !== 1) pass.clear = false;
    passes.set(stageId, pass);
  }

  const counts = new Map<string, VerifyPassCounts>();
  for (const { key, approved, clear } of passes.values()) {
    if (!clear || (approved !== "true" && approved !== "false")) continue;
    const count = counts.get(key) ?? { total: 0, approved: 0 };
    count.total += 1;
    if (approved === "true") count.approved += 1;
    counts.set(key, count);
  }
  return counts;
}

/**
 * Break agent calls down by step, harness, and model.
 *
 * Counts the same calls as `RunAgentUsageTable.list`: a call still working is
 * left out. A database from before the table (opened read-only) has no calls.
 */
export function queryAgentUsageBreakdown(
  db: Database,
  scope: AgentUsageScope,
): AgentUsageBreakdown {
  const cacheWrite = cacheWriteSql(db);
  if (!cacheWrite) return { calls: 0, callsWithTokens: 0, groups: [] };
  const [where, value] =
    "runId" in scope ? ["r.id = ?", scope.runId] : ["r.started_at >= ?", scope.since];
  const groups = db
    .query(
      `SELECT u.step, u.harness, NULLIF(u.model, '') AS model, COUNT(*) AS calls,
         COUNT(COALESCE(u.input_tokens, u.output_tokens, u.cached_input_tokens,
           u.reasoning_tokens, ${cacheWrite})) AS calls_with_tokens,
         SUM(COALESCE(u.duration_ms, MAX(0, r.finished_at - u.started_at))) AS duration_ms,
         SUM(u.input_tokens) AS input_tokens, SUM(u.output_tokens) AS output_tokens,
         SUM(u.cached_input_tokens) AS cached_input_tokens,
         SUM(u.reasoning_tokens) AS reasoning_tokens,
         SUM(${cacheWrite}) AS cache_write_tokens
       FROM run_agent_usage u JOIN runs r ON r.id = u.run_id
       WHERE ${where} AND (u.duration_ms IS NOT NULL OR r.finished_at IS NOT NULL)
       GROUP BY 1, 2, 3
       ORDER BY 6 DESC, 1, 2, 3`,
    )
    .all(value)
    .map(toGroup);
  const passes = verifyPasses(db, where, value);
  return {
    calls: groups.reduce((sum, group) => sum + group.calls, 0),
    callsWithTokens: groups.reduce((sum, group) => sum + group.callsWithTokens, 0),
    groups: groups.map((group) => {
      const counts = group.step === "verify" ? passes.get(groupKey(group)) : undefined;
      return counts ? { ...group, verifyPasses: counts } : group;
    }),
  };
}
