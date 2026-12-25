/**
 * Agent time and token table of `devintern worker stats` and `worker runs show`.
 */

import type { AgentUsageBreakdown } from "../state/run-agent-usage-breakdown";
import { formatDuration, formatPercent, table } from "./dashboard-read-format";

/** A count the harness did not report is unknown, not zero. */
function formatTokens(tokens: number | undefined): string {
  return tokens === undefined ? "unknown" : tokens.toLocaleString("en-US");
}

/**
 * Lines for a breakdown, starting with a blank one; none when there is no data
 * to read (`undefined`).
 */
export function renderAgentUsage(usage: AgentUsageBreakdown | undefined): string[] {
  if (!usage) return [];
  if (usage.calls === 0) return ["", "Agent usage: no finished agent calls recorded"];
  return [
    "",
    `Agent usage: tokens reported for ${usage.callsWithTokens} of ${usage.calls} ${usage.calls === 1 ? "call" : "calls"}`,
    table(
      [
        "STEP",
        "HARNESS",
        "MODEL",
        "CALLS",
        "WITH TOKENS",
        "TIME",
        "INPUT",
        "CACHED INPUT",
        "CACHE WRITE",
        "OUTPUT",
        "PASSES APPROVED",
      ],
      usage.groups.map((group) => [
        group.step,
        group.harness,
        group.model ?? "unknown",
        String(group.calls),
        String(group.callsWithTokens),
        formatDuration(group.durationMs),
        formatTokens(group.usage?.inputTokens),
        formatTokens(group.usage?.cachedInputTokens),
        formatTokens(group.usage?.cacheWriteTokens),
        formatTokens(group.usage?.outputTokens),
        group.verifyPasses
          ? `${formatPercent(group.verifyPasses.approved / group.verifyPasses.total)} (${group.verifyPasses.approved} of ${group.verifyPasses.total})`
          : group.step === "verify"
            ? "unknown"
            : "",
      ]),
    ),
  ];
}
