/**
 * PR outcomes by implementation model, in the text of `devintern worker stats`.
 */

import type {
  HarnessMergedPrTokens,
  PrOutcomeCounts,
  PrOutcomeGroup,
  PrOutcomes,
  PrSize,
  SizedPrOutcomes,
} from "../observability/dashboard-pr-outcomes";
import { formatDuration, formatPercent, table } from "./dashboard-read-format";

const SIZE_LABELS: Record<PrSize, string> = {
  "up-to-150": "up to 150",
  "151-400": "151-400",
  "401-900": "401-900",
  "over-900": "over 900",
  unknown: "unknown",
};

function prCount(count: number): string {
  return `${count} ${count === 1 ? "PR" : "PRs"}`;
}

/** `85% (41 of 48)`; no percentage without anything to count. */
export function share(part: number, total: number): string {
  return `${formatPercent(total > 0 ? part / total : null)} (${part} of ${total})`;
}

function outcomeCells(counts: PrOutcomeCounts, withUnknown: boolean): string[] {
  const { verify, timeToMerge } = counts;
  return [
    String(counts.prs),
    String(counts.merged),
    String(counts.closed),
    String(counts.open),
    ...(withUnknown ? [String(counts.unknownOutcome)] : []),
    share(counts.ciFixPrs, counts.prs),
    share(counts.feedbackPrs, counts.prs),
    verify.prs > 0 ? `${(verify.rounds / verify.prs).toFixed(1)} (${prCount(verify.prs)})` : "-",
    timeToMerge.medianMs === null
      ? "-"
      : `${formatDuration(timeToMerge.medianMs)} (${prCount(timeToMerge.prs)})`,
  ];
}

function names(group: { harness: string; model?: string }): string[] {
  return [group.harness, group.model ?? "unknown"];
}

/** One row per harness and model for all sizes, followed by one for each size. */
export function outcomeTable(
  groups: readonly ({ harness: string; model?: string } & SizedPrOutcomes)[],
): string {
  const withUnknown = groups.some((group) => group.unknownOutcome > 0);
  return table(
    [
      "HARNESS",
      "MODEL",
      "CHANGED LINES",
      "PRS",
      "MERGED",
      "CLOSED",
      "OPEN",
      ...(withUnknown ? ["UNKNOWN"] : []),
      "CI FIX",
      "FEEDBACK",
      "VERIFY ROUNDS",
      "START TO MERGE",
    ],
    groups.flatMap((group) => [
      [...names(group), "all", ...outcomeCells(group, withUnknown)],
      ...group.bySize.map((sized) => [
        ...names(group),
        SIZE_LABELS[sized.size],
        ...outcomeCells(sized, withUnknown),
      ]),
    ]),
  );
}

function weekLines(groups: PrOutcomeGroup[]): string[] {
  const rows = groups
    .flatMap((group) =>
      group.perWeek.map(({ weekStart, count }) => [weekStart, ...names(group), String(count)]),
    )
    // Stable: groups keep their order within a week.
    .sort(([a], [b]) => a.localeCompare(b));
  return ["", "PRs opened per week:", table(["WEEK OF", "HARNESS", "MODEL", "PRS"], rows)];
}

/**
 * Average tokens per merged PR, starting with a blank line.
 *
 * @param rows - Counts, each with the cells that go before its harness
 * @param leading - Headers of those cells
 */
export function tokenLines(
  rows: readonly { cells?: string[]; tokens: HarnessMergedPrTokens }[],
  leading: string[] = [],
): string[] {
  if (rows.length === 0) return [];
  const tokens = (count: number | undefined) => count?.toLocaleString("en-US") ?? "unknown";
  return [
    "",
    "Average tokens per merged PR (compare within one harness only):",
    table(
      [
        ...leading,
        "HARNESS",
        "MERGED PRS",
        "WITH ALL TOKENS",
        "INPUT",
        "CACHED INPUT",
        "CACHE WRITE",
        "OUTPUT",
      ],
      rows.map(({ cells = [], tokens: { harness, mergedPrs, prsWithTokens, average } }) => [
        ...cells,
        harness,
        String(mergedPrs),
        String(prsWithTokens),
        tokens(average?.inputTokens),
        tokens(average?.cachedInputTokens),
        tokens(average?.cacheWriteTokens),
        tokens(average?.outputTokens),
      ]),
    ),
  ];
}

/** Lines starting with a blank one; none when there is no data to read (`undefined`). */
export function renderPrOutcomes(outcomes: PrOutcomes | undefined): string[] {
  if (!outcomes) return [];
  if (outcomes.prs === 0) return ["", "PR outcomes by implementation model: no PRs opened"];
  const { groups } = outcomes;
  return [
    "",
    `PR outcomes by implementation model: ${prCount(outcomes.prs)} opened`,
    outcomeTable(groups),
    ...weekLines(groups),
    ...tokenLines(outcomes.tokensPerMergedPr.map((tokens) => ({ tokens }))),
  ];
}
