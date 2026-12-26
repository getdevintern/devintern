/** Model and token counts of one Codex run, read from its session log (see `codex.ts`). */

import { asObject, asString } from "../json-fields.js";
import type { AgentRunUsage } from "../limit-types.js";
import { parseCodexUsage } from "../stream-parsers/codex-json.js";
import type { AgentStreamUsage } from "../types.js";

/** Allowance for a log timestamp that is slightly older than our spawn time. */
export const CLOCK_SLACK_MS = 2000;

/** One record of a session log, or undefined when the line is not one. */
export function parseSessionLogLine(line: string): Record<string, unknown> | undefined {
  try {
    return asObject(JSON.parse(line));
  } catch {
    return undefined;
  }
}

const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

/**
 * What a session's running total grew by. A total below the baseline means the
 * CLI restarted its count, so all of it is new.
 */
function tokensSince(
  total: AgentStreamUsage,
  baseline: AgentStreamUsage,
): AgentStreamUsage | undefined {
  const restarted = TOKEN_FIELDS.some((field) => (total[field] ?? 0) < (baseline[field] ?? 0));
  const tokens: AgentStreamUsage = {};
  for (const field of TOKEN_FIELDS) {
    const value = total[field];
    if (value !== undefined) tokens[field] = restarted ? value : value - (baseline[field] ?? 0);
  }
  // No growth: the log repeats an earlier run's total, this run reported nothing.
  return Object.values(tokens).some((count) => count > 0) ? tokens : undefined;
}

/**
 * Follows a session log's running token total. The total covers the whole
 * session, so a resumed run counts from the last one before its first turn.
 */
class CodexRunUsage {
  private model: string | undefined;
  private total: AgentStreamUsage | undefined;
  private baseline: AgentStreamUsage = {};
  private started = false;

  /** @param current - Whether the record is recent enough to be this run's */
  record(type: string | undefined, payload: Record<string, unknown>, current: boolean): void {
    if (type === "turn_context") {
      if (current) this.model = asString(payload.model) ?? this.model;
    } else if (type === "event_msg") {
      this.event(payload, current);
    }
  }

  private event(payload: Record<string, unknown>, current: boolean): void {
    if (payload.type === "task_started" && current && !this.started) {
      this.started = true;
      this.baseline = this.total ?? {};
    } else if (payload.type === "token_count") {
      this.total = parseCodexUsage(asObject(payload.info)?.total_token_usage) ?? this.total;
      if (!current) this.baseline = this.total ?? {};
    }
  }

  read(): AgentRunUsage | undefined {
    const { model } = this;
    const tokens = this.total && tokensSince(this.total, this.baseline);
    if (!model && !tokens) return undefined;
    return { ...(model ? { model } : {}), ...(tokens ? { tokens } : {}) };
  }
}

/** Model and tokens a session log holds for a run that started at `sinceMs`. */
export function readCodexRunUsage(text: string, sinceMs: number): AgentRunUsage | undefined {
  const usage = new CodexRunUsage();
  for (const line of text.split("\n")) {
    // Most of a log is transcript; only these records matter here.
    if (!/"(?:token_count|task_started|turn_context)"/.test(line)) continue;
    const record = parseSessionLogLine(line);
    const payload = asObject(record?.payload);
    if (!payload) continue;
    const atMs = Date.parse(asString(record?.timestamp) ?? "");
    usage.record(asString(record?.type), payload, atMs >= sinceMs - CLOCK_SLACK_MS);
  }
  return usage.read();
}
