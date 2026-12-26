/**
 * Filters of `GET /api/runs`: the allowed values and limits, and the parser
 * from query parameters to a {@link RunFilter}.
 */

import { RUN_OUTCOME_CLASSES, isRunOutcomeClass } from "../state/run-outcome";
import type { RunFilter, RunOrigin, RunStatus } from "../state/run-recorder";

export const RUN_STATUSES: RunStatus[] = [
  "in_progress",
  "succeeded",
  "failed",
  "deferred",
  "escalated",
  "abandoned",
];
export const RUN_ORIGINS: RunOrigin[] = [
  "task",
  "error_monitor",
  "pr_mention",
  "ci_fix",
  "conflict_resolution",
  "auto_merge",
  "scheduled",
  "estimate",
  "manual",
  "local",
];

/** Upper bound for the `limit` query parameter of `GET /api/runs`. */
export const MAX_RUNS_LIMIT = 200;

/** Longest `search` query parameter of `GET /api/runs`. */
const MAX_RUN_SEARCH_LENGTH = 200;

/** The runs filter named by the query parameters, or why one of them is invalid. */
export function parseRunFilter(params: URLSearchParams): RunFilter | { error: string } {
  const rawStatus = params.get("status");
  const status = RUN_STATUSES.find((option) => option === rawStatus);
  if (rawStatus !== null && !status) {
    return { error: `status must be one of: ${RUN_STATUSES.join(", ")}` };
  }
  const rawOrigin = params.get("origin");
  const origin = RUN_ORIGINS.find((option) => option === rawOrigin);
  if (rawOrigin !== null && !origin) {
    return { error: `origin must be one of: ${RUN_ORIGINS.join(", ")}` };
  }
  const outcomeClass = params.get("outcomeClass") ?? undefined;
  if (outcomeClass !== undefined && !isRunOutcomeClass(outcomeClass)) {
    return { error: `outcomeClass must be one of: ${RUN_OUTCOME_CLASSES.join(", ")}` };
  }
  const search = params.get("search")?.trim();
  if (search && search.length > MAX_RUN_SEARCH_LENGTH) {
    return { error: `search must be at most ${MAX_RUN_SEARCH_LENGTH} characters` };
  }
  return {
    status,
    origin,
    outcomeClass,
    search,
    taskKey: params.get("taskKey") ?? undefined,
    automationId: params.get("automationId") ?? undefined,
    proposalId: params.get("proposalId") ?? undefined,
  };
}
