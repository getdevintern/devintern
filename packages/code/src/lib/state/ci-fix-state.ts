/** The `ci_fix_state` row: a PR's CI autofix retry budget and re-run marker. */

import type { Database } from "bun:sqlite";
import { z } from "zod";

import {
  optionalString,
  parseRowObject,
  requireNonNegativeInteger,
  RowParseError,
} from "./row-parse";

/** Why a PR's CI repair waits for its base branch (stored as JSON). */
const baseHoldSchema = z.object({
  /** PR head the hold applies to. */
  headSha: z.string(),
  /** Checks seen failing on the base for the same reason; empty while only waiting. */
  checks: z.array(z.string()),
  /** When the base was first seen failing (ms); kept while the head moves. */
  since: z.number().optional(),
  /** Base commit last seen with the failure. */
  baseSha: z.string().optional(),
  /** When the wait for a missing base result started (ms). */
  waitingSince: z.number().optional(),
  /** When the recovered base was asked to be merged into the PR (ms). */
  mergeRequestedAt: z.number().optional(),
});
export type CiBaseHoldState = z.infer<typeof baseHoldSchema>;

/** Consecutive CI-fix bookkeeping for one agent-created PR. */
export interface CiFixState {
  consecutiveFailures: number;
  /** Head SHA the worker handed to a person; no repair runs on it any more. */
  escalatedSha?: string;
  /**
   * Head SHA whose failed CI jobs were re-run. Written before the request, so
   * a worker restart cannot repeat it.
   */
  rerunSha?: string;
  /** The provider accepted the re-run; false when a restart cut the request off. */
  rerunAccepted?: boolean;
  /** Set while the repair waits for the PR's base branch. */
  baseHold?: CiBaseHoldState;
}

function parseBaseHold(text: string | undefined): CiBaseHoldState | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  const parsed = baseHoldSchema.safeParse(value);
  if (!parsed.success) {
    throw new RowParseError("ci_fix_state row", 'column "base_hold" is not a valid base hold');
  }
  return parsed.data;
}

/**
 * Read CI autofix retry state, defaulting to a fresh budget only when no row
 * exists. A malformed row throws so corruption cannot reset the retry cap.
 * The periodic watcher catches the error per PR and continues polling other
 * PRs; a fully green CI result can repair the row safely.
 */
export function readCiFixState(db: Database, repo: string, prNumber: number): CiFixState {
  const row = db
    .query(
      `SELECT consecutive_failures, escalated_sha, rerun_sha, rerun_accepted, base_hold
       FROM ci_fix_state
       WHERE repo = ? AND pr_number = ?`,
    )
    .get(repo, prNumber);
  if (!row) {
    return { consecutiveFailures: 0 };
  }
  const record = parseRowObject(row, "ci_fix_state row");
  return {
    consecutiveFailures: requireNonNegativeInteger(
      record,
      "consecutive_failures",
      "ci_fix_state row",
    ),
    escalatedSha: optionalString(record, "escalated_sha", "ci_fix_state row"),
    rerunSha: optionalString(record, "rerun_sha", "ci_fix_state row"),
    rerunAccepted:
      requireNonNegativeInteger(record, "rerun_accepted", "ci_fix_state row") !== 0 || undefined,
    baseHold: parseBaseHold(optionalString(record, "base_hold", "ci_fix_state row")),
  };
}

/** Persist CI autofix retry state. */
export function writeCiFixState(
  db: Database,
  repo: string,
  prNumber: number,
  state: CiFixState,
): void {
  db.run(
    `INSERT INTO ci_fix_state
       (repo, pr_number, consecutive_failures, escalated_sha, rerun_sha, rerun_accepted, base_hold,
        updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo, pr_number) DO UPDATE SET
       consecutive_failures = excluded.consecutive_failures,
       escalated_sha = excluded.escalated_sha,
       rerun_sha = excluded.rerun_sha,
       rerun_accepted = excluded.rerun_accepted,
       base_hold = excluded.base_hold,
       updated_at = excluded.updated_at`,
    [
      repo,
      prNumber,
      state.consecutiveFailures,
      state.escalatedSha ?? null,
      state.rerunSha ?? null,
      state.rerunAccepted ? 1 : 0,
      state.baseHold ? JSON.stringify(state.baseHold) : null,
      Date.now(),
    ],
  );
}
