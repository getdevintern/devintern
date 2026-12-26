/** The schedule a person types for a bundled pack, in the dashboard's add dialog. */

import type { CatalogSchedule } from "../automation/catalog";
import { nextScheduleOccurrence, parseCronOrIntervalSchedule } from "../automation/config";

/** Longest schedule text accepted. */
export const MAX_SCHEDULE_CHARS = 200;

export type ParsedSchedule = { schedule: CatalogSchedule; nextRunAt: number } | { error: string };

/** Parse `0 8 * * 1` or `6h`; one that never comes due is invalid too. */
export function parsePackSchedule(text: string): ParsedSchedule {
  const value = text.trim().split(/\s+/).join(" ");
  const invalid = {
    error: `"${value}" is not a schedule: use a five-field cron expression such as 0 8 * * 1, or an interval such as 12h`,
  };
  const parsed = parseCronOrIntervalSchedule(
    /^\d+[a-z]*$/i.test(value) ? { interval: value } : { cron: value },
    { label: "schedule" },
    [],
  );
  if (!parsed) return invalid;
  try {
    const nextRunAt = nextScheduleOccurrence(parsed, Date.now());
    return { schedule: { cron: parsed.cron, interval: parsed.interval }, nextRunAt };
  } catch {
    return invalid;
  }
}
