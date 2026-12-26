/** A pack's schedule as text. */

import type { CatalogSchedule } from "./catalog";

const WEEKDAYS = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];

/** The schedule as configured: `cron 0 8 * * 1`. */
export function formatSchedule(schedule: CatalogSchedule): string {
  if (schedule.cron) return `cron ${schedule.cron}`;
  if (schedule.interval) return `every ${schedule.interval}`;
  return "no schedule";
}

/** `Mondays at 08:00` for a plain daily or weekly cron, otherwise {@link formatSchedule}. */
export function describeSchedule(schedule: CatalogSchedule): string {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-6])$/.exec(schedule.cron ?? "");
  if (!match) return formatSchedule(schedule);
  const [, minute = "", hour = "", weekday = ""] = match;
  const day = weekday === "*" ? "every day" : WEEKDAYS[Number(weekday)];
  return `${day} at ${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
}
