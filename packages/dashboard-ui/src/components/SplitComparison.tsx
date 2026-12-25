/**
 * How the models of each routing split compare, on the Stats view. Models are
 * listed by name and never ranked.
 */

import { countOf, OutcomeRows } from "@/components/OutcomeRows";
import type { Measure } from "@/components/OutcomeRows";
import { OutcomesBySize, TokensPerMergedPr } from "@/components/PrOutcomes";
import type { SplitComparison, SplitComparisons, SplitModelOutcomes } from "@/lib/api-stats";
import { formatRate, formatSpan } from "@/lib/utils";

function measures(row: SplitModelOutcomes): Measure[] {
  const { switched, verify, implementation } = row;
  const verified = verify.tasks > 0;
  return [
    { label: "Running", value: String(row.running) },
    { label: "No PR", value: String(row.withoutPr) },
    { label: "With PR", value: String(row.withPr) },
    {
      label: "Switched",
      value: switched.known > 0 ? String(switched.tasks) : "–",
      ...(switched.known > 0 ? { basis: `of ${switched.known}` } : {}),
    },
    {
      label: "First verify approved",
      value: formatRate(verified ? verify.firstApproved / verify.tasks : null),
      ...(verified ? { basis: `${verify.firstApproved} of ${verify.tasks}` } : {}),
    },
    {
      label: "Verify rounds",
      value: verified ? (verify.rounds / verify.tasks).toFixed(1) : "–",
      ...(verified ? { basis: countOf(verify.tasks, "task") } : {}),
    },
    {
      label: "Implementation",
      value: implementation.medianMs === null ? "–" : formatSpan(implementation.medianMs),
      ...(implementation.medianMs === null ? {} : { basis: countOf(implementation.tasks, "task") }),
    },
  ];
}

function weightsText(weights: SplitComparison["weights"]): string | null {
  if (weights.length === 0) return null;
  const sets = weights.map((set) =>
    Object.entries(set)
      .map(([model, weight]) => `${model} ${weight}`)
      .join(", "),
  );
  return sets.length > 1
    ? `The weights changed between these tasks: ${sets.join("; then ")}. The models may have got tasks from different times.`
    : `Weights: ${sets.join("")}.`;
}

function RuleComparison({
  comparison,
  minFinishedTasks,
}: {
  comparison: SplitComparison;
  minFinishedTasks: number;
}) {
  const { rule, models, tooFewTasks } = comparison;
  const hasPrs = models.some(({ prs }) => prs.prs > 0);
  const tokens = models.flatMap(({ model, tokensPerMergedPr }) =>
    tokensPerMergedPr.map((row) => ({ ...row, model })),
  );
  const assigned = models.reduce((sum, { tasks }) => sum + tasks, 0);
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-[0.8125rem] font-medium [overflow-wrap:anywhere]">
          {rule}{" "}
          <span className="text-xs font-normal text-subtle-foreground">
            {countOf(assigned, "task")}
          </span>
        </h3>
        <p className="subtle-text text-xs [overflow-wrap:anywhere]">
          {weightsText(comparison.weights)}
        </p>
        {tooFewTasks ? (
          <p className="mt-1 text-[0.8125rem]">
            Too little data to compare: at least one model has fewer than {minFinishedTasks}{" "}
            finished tasks.
          </p>
        ) : null}
      </div>
      <OutcomeRows
        rows={models.map((row) => ({
          harness: row.harness,
          model: row.model,
          total: row.tasks,
          measures: measures(row),
        }))}
        unit="task"
      />
      {hasPrs ? (
        <div>
          <h4 className="mb-2 text-[0.8125rem] font-medium">PRs of these tasks</h4>
          <OutcomesBySize
            groups={models.map(({ harness, model, prs }) => ({ harness, model, ...prs }))}
          />
        </div>
      ) : null}
      <TokensPerMergedPr rows={tokens} heading="h4" />
    </div>
  );
}

/** The section. Renders nothing when no split assigned a task in the window. */
export function SplitComparisonSection({
  comparisons,
}: {
  comparisons: SplitComparisons | undefined;
}) {
  if (!comparisons || comparisons.rules.length === 0) return null;
  return (
    <section data-slot="split-comparison" className="@container min-w-0">
      <h2 className="section-title">Model split comparison</h2>
      <p className="subtle-text mt-1 text-xs">
        Tasks a routing split assigned in this window, by assigned model, failed ones included.
        Switched counts tasks that another model or agent implemented in the end.
      </p>
      <div className="mt-3 space-y-8">
        {comparisons.rules.map((comparison) => (
          <RuleComparison
            key={comparison.rule}
            comparison={comparison}
            minFinishedTasks={comparisons.minFinishedTasks}
          />
        ))}
      </div>
    </section>
  );
}
