/**
 * How agent PRs turned out, by the harness and model that implemented them, on
 * the Stats view. One size of PR can be picked, because models are given
 * different work.
 */

import { useState } from "react";

import { Count, Tokens } from "@/components/AgentUsage";
import { countOf, modelName, OutcomeRows } from "@/components/OutcomeRows";
import type { Measure } from "@/components/OutcomeRows";
import { FilterGroup } from "@/components/shared";
import type {
  HarnessMergedPrTokens,
  PrOutcomeCounts,
  PrOutcomeGroup,
  PrOutcomes,
  PrSize,
} from "@/lib/api-stats";
import { formatRate, formatSpan } from "@/lib/utils";

type SizeFilter = "all" | PrSize;

const SIZE_LABELS: Record<SizeFilter, string> = {
  all: "All sizes",
  "up-to-150": "Up to 150",
  "151-400": "151–400",
  "401-900": "401–900",
  "over-900": "Over 900",
  unknown: "Unknown size",
};
const SIZES = Object.keys(SIZE_LABELS) as SizeFilter[];

/** Weeks the opened-per-week strips show; more would be too thin on a phone. */
const MAX_WEEKS = 26;
const WEEK_MS = 7 * 86_400_000;

/** The outcomes of one model's PRs. */
type SizedGroup = Pick<PrOutcomeGroup, "harness" | "model" | "bySize"> & PrOutcomeCounts;

interface Row {
  group: SizedGroup;
  counts: PrOutcomeCounts;
}

function groupId(group: PrOutcomeGroup): string {
  return JSON.stringify([group.harness, group.model]);
}

function measures(counts: PrOutcomeCounts): Measure[] {
  const { prs, verify, timeToMerge } = counts;
  const rate = (count: number) => formatRate(prs > 0 ? count / prs : null);
  return [
    { label: "Merged", value: String(counts.merged) },
    {
      label: "Closed",
      value: String(counts.closed),
      ...(counts.unknownOutcome > 0 ? { basis: `+${counts.unknownOutcome} unknown` } : {}),
    },
    { label: "Open", value: String(counts.open) },
    {
      label: "CI fix",
      value: rate(counts.ciFixPrs),
      basis: `${counts.ciFixPrs} of ${prs}`,
    },
    {
      label: "Feedback",
      value: rate(counts.feedbackPrs),
      basis: `${counts.feedbackPrs} of ${prs}`,
    },
    {
      label: "Verify rounds",
      value: verify.prs > 0 ? (verify.rounds / verify.prs).toFixed(1) : "–",
      ...(verify.prs > 0 ? { basis: countOf(verify.prs, "PR") } : {}),
    },
    {
      label: "Start to merge",
      value: timeToMerge.medianMs === null ? "–" : formatSpan(timeToMerge.medianMs),
      ...(timeToMerge.medianMs === null ? {} : { basis: countOf(timeToMerge.prs, "PR") }),
    },
  ];
}

/** Every week from the first to the last one with a PR, the most recent `MAX_WEEKS` of them. */
export function openedWeeks(groups: readonly PrOutcomeGroup[]): string[] {
  const times = groups
    .flatMap((group) => group.perWeek.map(({ weekStart }) => Date.parse(`${weekStart}T00:00:00Z`)))
    .filter((time) => !Number.isNaN(time));
  if (times.length === 0) return [];
  const last = Math.max(...times);
  const first = Math.max(Math.min(...times), last - (MAX_WEEKS - 1) * WEEK_MS);
  return Array.from({ length: Math.round((last - first) / WEEK_MS) + 1 }, (_, index) =>
    new Date(first + index * WEEK_MS).toISOString().slice(0, 10),
  );
}

function weekLabel(weekStart: string): string {
  return new Date(`${weekStart}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/** One strip of weekly columns per model, on a shared scale, so a changed default shows. */
function OpenedPerWeek({ groups }: { groups: PrOutcomeGroup[] }) {
  const weeks = openedWeeks(groups);
  const [first] = weeks;
  const last = weeks.at(-1);
  // A single week shows no change over time.
  if (!first || !last || weeks.length < 2) return null;
  const strips = groups.map((group) => {
    const counts = new Map(group.perWeek.map(({ weekStart, count }) => [weekStart, count]));
    return { group, counts: weeks.map((week) => ({ week, count: counts.get(week) ?? 0 })) };
  });
  const shown = strips.filter(({ counts }) => counts.some(({ count }) => count > 0));
  const max = Math.max(...shown.flatMap(({ counts }) => counts.map(({ count }) => count)));
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <h3 className="text-[0.8125rem] font-medium">PRs opened per week</h3>
      <ul className="mt-3 space-y-3">
        {shown.map(({ group, counts }) => (
          <li
            key={groupId(group)}
            className="grid gap-x-4 gap-y-1 text-[0.8125rem] @2xl:grid-cols-[12rem_1fr] @2xl:items-end"
          >
            <div className="min-w-0 [overflow-wrap:anywhere]">
              {modelName(group)}{" "}
              <span className="text-xs text-subtle-foreground">{group.harness}</span>
            </div>
            <ol className="flex h-14 gap-0.5 border-b border-border-strong">
              {counts.map(({ week, count }) => (
                <li
                  key={week}
                  title={`Week of ${week}: ${countOf(count, "PR")}`}
                  className="group flex min-w-0 flex-1 flex-col items-center justify-end hover:bg-raised"
                >
                  <span className="sr-only">
                    Week of {week}: {countOf(count, "PR")}
                  </span>
                  {count > 0 ? (
                    <>
                      <span
                        aria-hidden="true"
                        className="text-[0.6875rem] leading-4 tabular-nums text-muted-foreground"
                      >
                        {count}
                      </span>
                      <span
                        aria-hidden="true"
                        className="w-full max-w-6 shrink-0 rounded-t-sm bg-chart-1"
                        style={{ height: `${Math.max(2, (count / max) * 38)}px` }}
                      />
                    </>
                  ) : null}
                </li>
              ))}
            </ol>
          </li>
        ))}
      </ul>
      <div
        aria-hidden="true"
        className="mt-1 flex justify-between text-xs text-subtle-foreground @2xl:pl-[13rem]"
      >
        <span>{weekLabel(first)}</span>
        <span>{weekLabel(last)}</span>
      </div>
    </div>
  );
}

/** Average tokens per merged PR, by the harness that spent them and, when given, assigned model. */
export function TokensPerMergedPr({
  rows,
  heading: Heading = "h3",
}: {
  rows: (HarnessMergedPrTokens & { model?: string })[];
  heading?: "h3" | "h4";
}) {
  if (rows.length === 0) return null;
  return (
    <div className="rounded-lg border border-border bg-card">
      <div className="px-4 pt-4">
        <Heading className="text-[0.8125rem] font-medium">Average tokens per merged PR</Heading>
        <p className="subtle-text mt-1 text-xs">
          All runs on a PR, counted only when every call reported its tokens. Compare within one
          harness.
        </p>
      </div>
      <ul className="divide-y divide-border text-[0.8125rem]">
        {rows.map(({ harness, model, mergedPrs, prsWithTokens, average }) => (
          <li key={JSON.stringify([model, harness])} className="space-y-2 px-4 py-3">
            <div className="flex items-baseline justify-between gap-3">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium">{model ?? harness}</span>{" "}
                {model ? <span className="text-xs text-subtle-foreground">{harness}</span> : null}
              </div>
              <span className="text-xs text-subtle-foreground tabular-nums">
                from {prsWithTokens} of {countOf(mergedPrs, "PR")}
              </span>
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-2 @md:grid-cols-4">
              <Count label="Input">
                <Tokens count={average?.inputTokens} />
              </Count>
              <Count label="Cached input">
                <Tokens count={average?.cachedInputTokens} />
              </Count>
              <Count label="Cache write">
                <Tokens count={average?.cacheWriteTokens} />
              </Count>
              <Count label="Output">
                <Tokens count={average?.outputTokens} />
              </Count>
            </dl>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The rows for one size, most PRs first. */
export function rowsForSize(groups: readonly SizedGroup[], size: SizeFilter): Row[] {
  if (size === "all") return groups.map((group) => ({ group, counts: group }));
  return groups
    .flatMap((group) => {
      const counts = group.bySize.find((sized) => sized.size === size);
      return counts ? [{ group, counts }] : [];
    })
    .sort((a, b) => b.counts.prs - a.counts.prs);
}

/** The outcomes of each model's PRs, for all sizes or a picked one. */
export function OutcomesBySize({ groups }: { groups: readonly SizedGroup[] }) {
  const [picked, setPicked] = useState<SizeFilter>("all");
  const sizes = SIZES.filter((size) => rowsForSize(groups, size).length > 0);
  // The picked size can be missing from another window.
  const size = sizes.includes(picked) ? picked : "all";
  const rows = rowsForSize(groups, size).map(({ group, counts }) => ({
    harness: group.harness,
    model: group.model,
    total: counts.prs,
    measures: measures(counts),
  }));
  return (
    <div className="space-y-4">
      <FilterGroup
        options={sizes}
        value={size}
        onChange={setPicked}
        formatLabel={(option) => SIZE_LABELS[option]}
      />
      <OutcomeRows rows={rows} unit="PR" />
    </div>
  );
}

/** The section. Renders nothing for a worker that does not send the data. */
export function PrOutcomesSection({ outcomes }: { outcomes: PrOutcomes | undefined }) {
  if (!outcomes) return null;
  const { groups } = outcomes;
  return (
    <section data-slot="pr-outcomes" className="@container min-w-0">
      <h2 className="section-title">PR outcomes by implementation model</h2>
      <p className="subtle-text mt-1 text-xs">
        {outcomes.prs === 0
          ? "No agent PRs opened in this window."
          : `${countOf(outcomes.prs, "PR")} opened in this window. Models get different work, so compare PRs with a similar number of changed lines.`}
      </p>
      {outcomes.prs > 0 ? (
        <div className="mt-2 space-y-4">
          <OutcomesBySize groups={groups} />
          <OpenedPerWeek groups={groups} />
          <TokensPerMergedPr rows={outcomes.tokensPerMergedPr} />
        </div>
      ) : null}
    </section>
  );
}
