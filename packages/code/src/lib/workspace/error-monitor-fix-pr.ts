/**
 * Task naming for error-monitor runs, and the lookup of a still-open fix PR
 * from an earlier run for the same issue.
 *
 * The task file name becomes the run's task key, which `agent_prs` records, so
 * the PRs of an issue are found by that key. A regression run gets its own key
 * (and therefore its own branch) instead of reopening the merged one.
 */

import { sanitizeMarkdownTaskKey } from "@devintern/task-trackers";

import type { ErrorMonitorIssue } from "../acquirers/error-monitor";
import type { AgentPr, WorkerState } from "../state/worker-state";
import type { WorkspaceConfig } from "./config";
import { createFixPrClosedCheck } from "./error-monitor-fix-pr-state";

const REGRESSION_SUFFIX = "-regression-";

export function errorMonitorTaskFileStem(
  sourceId: string,
  displayId: string,
  regressedAt?: number,
): string {
  const stem = `${sourceId}-${displayId}`.replace(/[^a-zA-Z0-9._-]+/g, "-");
  if (regressedAt === undefined) return stem;
  // Seconds keep the suffix short; the base is cut so the suffix survives the
  // task key's 80-character cap.
  const suffix = `${REGRESSION_SUFFIX}${Math.floor(regressedAt / 1000)}`;
  return `${stem.slice(0, 80 - suffix.length)}${suffix}`;
}

/** Whether a recorded task key belongs to the first or a regression run of the issue. */
function isTaskKeyOfIssue(taskKey: string, sourceId: string, displayId: string): boolean {
  if (taskKey === sanitizeMarkdownTaskKey(errorMonitorTaskFileStem(sourceId, displayId))) {
    return true;
  }
  const match = /-regression-(\d+)$/.exec(taskKey);
  if (!match) return false;
  const stem = errorMonitorTaskFileStem(sourceId, displayId, Number(match[1]) * 1000);
  return taskKey === sanitizeMarkdownTaskKey(stem);
}

/**
 * Build the acquirer's open-fix-PR lookup. A PR the registry still lists as
 * open is confirmed with its code host (which also records a merge or close
 * nobody observed yet). When the host cannot answer, the lookup throws, so the
 * regression stays unclaimed and is decided on a later poll.
 */
export function createOpenFixPrLookup(options: {
  config: WorkspaceConfig;
  workspaceDir: string;
  workerState: Pick<
    WorkerState,
    "listOpenAgentChangeRequests" | "markAgentPrClosed" | "markAgentChangeRequestClosed"
  >;
  sourceId: string;
  repo: string;
  /** Test seam for the code host confirmation. */
  isClosedOnHost?: (pr: AgentPr) => Promise<boolean>;
}): (issue: ErrorMonitorIssue) => Promise<string | null> {
  const { workerState, sourceId } = options;
  const isClosedOnHost = options.isClosedOnHost ?? createFixPrClosedCheck(options);
  return async (issue) => {
    for (const pr of workerState.listOpenAgentChangeRequests()) {
      if (!pr.taskKey || !isTaskKeyOfIssue(pr.taskKey, sourceId, issue.displayId)) continue;
      if (await isClosedOnHost(pr)) continue;
      return pr.webUrl;
    }
    return null;
  };
}
