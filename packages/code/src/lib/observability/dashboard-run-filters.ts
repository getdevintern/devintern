/**
 * Allowed values for the `status` and `origin` filters of `GET /api/runs`,
 * and the largest page of runs one request may ask for.
 */

import type { RunOrigin, RunStatus } from "../state/run-recorder";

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
