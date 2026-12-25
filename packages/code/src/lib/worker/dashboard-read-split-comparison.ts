/**
 * The models of each routing split, in the text of `devintern worker stats`.
 */

import type {
  SplitComparison,
  SplitComparisons,
  SplitModelOutcomes,
} from "../observability/dashboard-split-comparison";
import { formatDuration, table } from "./dashboard-read-format";
import { outcomeTable, share, tokenLines } from "./dashboard-read-pr-outcomes";

function taskCount(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"}`;
}

function taskCells(row: SplitModelOutcomes): string[] {
  const { switched, verify, implementation } = row;
  return [
    row.harness,
    row.model,
    String(row.tasks),
    String(row.running),
    String(row.withoutPr),
    String(row.withPr),
    switched.known > 0 ? `${switched.tasks} of ${switched.known}` : "-",
    verify.tasks > 0 ? share(verify.firstApproved, verify.tasks) : "-",
    verify.tasks > 0
      ? `${(verify.rounds / verify.tasks).toFixed(1)} (${taskCount(verify.tasks)})`
      : "-",
    implementation.medianMs === null
      ? "-"
      : `${formatDuration(implementation.medianMs)} (${taskCount(implementation.tasks)})`,
  ];
}

function weightsLine(weights: SplitComparison["weights"]): string[] {
  if (weights.length === 0) return [];
  const sets = weights.map((set) =>
    Object.entries(set)
      .map(([model, weight]) => `${model} ${weight}`)
      .join(", "),
  );
  return [
    sets.length > 1
      ? `The weights changed between these tasks: ${sets.join("; then ")}. The models may have got tasks from different times.`
      : `Weights: ${sets.join("")}`,
  ];
}

function ruleLines(comparison: SplitComparison, minFinishedTasks: number): string[] {
  const { rule, weights, tooFewTasks, models } = comparison;
  return [
    "",
    `Model split ${rule}: ${taskCount(models.reduce((sum, { tasks }) => sum + tasks, 0))} assigned`,
    ...weightsLine(weights),
    ...(tooFewTasks
      ? [
          `Too little data to compare: at least one model has fewer than ${minFinishedTasks} finished tasks.`,
        ]
      : []),
    table(
      [
        "HARNESS",
        "ASSIGNED MODEL",
        "TASKS",
        "RUNNING",
        "NO PR",
        "WITH PR",
        "SWITCHED",
        "FIRST VERIFY APPROVED",
        "VERIFY ROUNDS",
        "IMPLEMENTATION",
      ],
      models.map(taskCells),
    ),
    ...(models.some(({ prs }) => prs.prs > 0)
      ? [
          "",
          "PRs of these tasks, by assigned model:",
          outcomeTable(models.map(({ harness, model, prs }) => ({ harness, model, ...prs }))),
        ]
      : []),
    ...tokenLines(
      models.flatMap(({ model, tokensPerMergedPr }) =>
        tokensPerMergedPr.map((tokens) => ({ cells: [model], tokens })),
      ),
      ["ASSIGNED MODEL"],
    ),
  ];
}

/** Lines starting with a blank one; none when no split assigned a task. */
export function renderSplitComparisons(comparisons: SplitComparisons | undefined): string[] {
  if (!comparisons) return [];
  return comparisons.rules.flatMap((rule) => ruleLines(rule, comparisons.minFinishedTasks));
}
