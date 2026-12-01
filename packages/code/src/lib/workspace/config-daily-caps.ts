/** `[workspace.execution]` per-day caps (enforced by `worker/daily-cap.ts`). */

import { readOptionalInteger } from "./config-readers";

/**
 * Parse `max_runs_per_day` and `max_agent_minutes_per_day`: optional positive
 * integers, absent from the result when unset (no cap).
 *
 * @param table - The `[workspace.execution]` table
 * @param errors - Accumulator for validation problems
 */
export function parseDailyCaps(
  table: Record<string, unknown>,
  errors: string[],
): { maxRunsPerDay?: number; maxAgentMinutesPerDay?: number } {
  const label = "[workspace.execution]";
  const read = (key: string): number | undefined =>
    readOptionalInteger(table, key, label, errors, {
      min: 1,
      message: `${label}.${key} must be a positive integer.`,
    });
  const maxRunsPerDay = read("max_runs_per_day");
  const maxAgentMinutesPerDay = read("max_agent_minutes_per_day");
  return {
    ...(maxRunsPerDay !== undefined ? { maxRunsPerDay } : {}),
    ...(maxAgentMinutesPerDay !== undefined ? { maxAgentMinutesPerDay } : {}),
  };
}
