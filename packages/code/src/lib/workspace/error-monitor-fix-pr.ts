/**
 * Task naming for error-monitor runs, and the lookup of a still-open fix PR
 * from an earlier run for the same issue.
 *
 * The task file name becomes the run's task key, which `agent_prs` records, so
 * the PRs of an issue are found by that key. A regression run gets its own key
 * (and therefore its own branch) instead of reopening the merged one.
 */

import { createHash } from "node:crypto";

import { sanitizeMarkdownTaskKey } from "@devintern/task-trackers";

import type { ErrorMonitorIssue } from "../acquirers/error-monitor";
import type { AgentPr, WorkerState } from "../state/worker-state";
import type { WorkspaceConfig } from "./config";
import { createFixPrClosedCheck } from "./error-monitor-fix-pr-state";

const REGRESSION_SUFFIX = "-regression-";

/**
 * Deadline for one whole lookup, code host requests and their retries
 * included. It runs inside a poll tick, so an unanswered request would
 * otherwise stop the monitor from polling at all.
 */
const LOOKUP_TIMEOUT_MS = 15_000;

/** Run `run` with a signal that aborts it, and reject even if it ignores the signal. */
async function withDeadline<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new Error(`the code host did not answer within ${timeoutMs}ms`);
    reject(error);
    controller.abort(error);
  }, timeoutMs);
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function errorMonitorTaskFileStem(
  sourceId: string,
  displayId: string,
  regressedAt?: number,
): string {
  const stem = `${sourceId}-${displayId}`.replace(/[^a-zA-Z0-9._-]+/g, "-");
  if (regressedAt === undefined) return stem;
  // Seconds keep the suffix short. A stem too long for the task key's
  // 80-character cap is cut so the suffix survives, and gets a hash of the full
  // ids: the cut drops the end of the display id, which tells issues apart.
  const suffix = `${REGRESSION_SUFFIX}${Math.floor(regressedAt / 1000)}`;
  if (stem.length + suffix.length <= 80) return `${stem}${suffix}`;
  const hash = createHash("sha256").update(`${sourceId}\0${displayId}`).digest("hex").slice(0, 10);
  const tail = `-${hash}${suffix}`;
  return `${stem.slice(0, 80 - tail.length)}${tail}`;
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
  isClosedOnHost?: (pr: AgentPr, signal: AbortSignal) => Promise<boolean>;
  /** Override of the lookup deadline (tests). */
  timeoutMs?: number;
}): (issue: ErrorMonitorIssue) => Promise<string | null> {
  const { workerState, sourceId } = options;
  const isClosedOnHost = options.isClosedOnHost ?? createFixPrClosedCheck(options);
  return (issue) =>
    withDeadline(options.timeoutMs ?? LOOKUP_TIMEOUT_MS, async (signal) => {
      for (const pr of workerState.listOpenAgentChangeRequests()) {
        if (!pr.taskKey || !isTaskKeyOfIssue(pr.taskKey, sourceId, issue.displayId)) continue;
        signal.throwIfAborted();
        if (await isClosedOnHost(pr, signal)) continue;
        return pr.webUrl;
      }
      return null;
    });
}
