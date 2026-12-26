/**
 * What each automation did in the stats window, for `GET /api/stats`: its
 * runs and their time, the PRs they opened, and the tasks they delegated.
 */

import type { AutomationRun, AutomationWork } from "../state/run-automation-work";
import { groupBy } from "./dashboard-pr-outcomes";

/** One automation's runs in the window. Also sent for one no longer configured. */
export interface AutomationStats {
  id: string;
  /** Scheduled and manual runs, minus runs interrupted by a clean worker stop. */
  runs: number;
  failed: number;
  escalated: number;
  /** Distinct PRs of those runs. */
  prs: number;
  /** Of `prs`, those merged by now. */
  mergedPrs: number;
  /** Ad-hoc tasks those runs delegated. */
  tasks: number;
  /** Total time of the finished runs. */
  runMs: number;
}

function runTime({ startedAt, finishedAt }: AutomationRun): number {
  return finishedAt === undefined ? 0 : Math.max(0, finishedAt - startedAt);
}

/**
 * Count the work of each automation, longest total run time first.
 *
 * @param work - Runs in the window and their tasks
 * @param mergedPrUrls - Which of these PR URLs merged, by the agent-PR registry
 */
export function computeAutomationStats(
  work: AutomationWork,
  mergedPrUrls: (urls: readonly string[]) => ReadonlySet<string>,
): AutomationStats[] {
  const prUrls = (runs: readonly AutomationRun[]) => [
    ...new Set(runs.flatMap(({ prUrl }) => (prUrl ? [prUrl] : []))),
  ];
  const merged = mergedPrUrls(prUrls(work.runs));
  const tasksByRun = groupBy(work.tasks, ({ runId }) => String(runId));
  return [...groupBy(work.runs, ({ automationId }) => automationId)]
    .map(([id, runs]) => {
      const prs = prUrls(runs);
      return {
        id,
        runs: runs.length,
        failed: runs.filter(({ status }) => status === "failed").length,
        escalated: runs.filter(({ status }) => status === "escalated").length,
        prs: prs.length,
        mergedPrs: prs.filter((url) => merged.has(url)).length,
        tasks: runs.reduce((sum, run) => sum + (tasksByRun.get(String(run.id))?.length ?? 0), 0),
        runMs: runs.reduce((sum, run) => sum + runTime(run), 0),
      };
    })
    .sort((a, b) => b.runMs - a.runMs || b.runs - a.runs || a.id.localeCompare(b.id));
}
