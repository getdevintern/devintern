/**
 * Daily PR groups (`<kind>:<repo>:<YYYY-MM-DD>`): the wording of their day,
 * and the series (kind and repository, every day) a mute covers.
 */

import type { Database } from "bun:sqlite";

import { parseRowObject, requireNumber, requireString } from "../state/row-parse";

const DAILY_KEY = /^((?:pr_opened|pr_auto_merged):.+):(\d{4}-\d{2}-\d{2})$/;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Dec 30` for a `YYYY-MM-DD` day. */
export function dayLabel(day: string): string {
  const [, month, date] = day.split("-").map(Number);
  return `${MONTHS[month - 1]} ${date}`;
}

/** A daily group key without its date; undefined for every other key. */
export function dailySeriesKey(groupKey: string): string | undefined {
  return DAILY_KEY.exec(groupKey)?.[1];
}

/**
 * Name the day in stored daily titles that still say "today". Only the title
 * changes, so no row resurfaces as unread or is delivered again.
 *
 * @param db - Writable connection holding the notification tables
 * @returns Rows retitled
 */
export function retitleDailyRows(db: Database): number {
  const rows = db
    .query(
      `SELECT id, group_key, title FROM notifications
       WHERE kind IN ('pr_opened', 'pr_auto_merged') AND title LIKE '% today'`,
    )
    .all();
  let retitled = 0;
  for (const value of rows) {
    const row = parseRowObject(value, "notifications row");
    const day = DAILY_KEY.exec(requireString(row, "group_key", "notifications row"))?.[2];
    if (!day) continue;
    const title = requireString(row, "title", "notifications row");
    db.run("UPDATE notifications SET title = ? WHERE id = ?", [
      title.replace(/ today$/, ` on ${dayLabel(day)}`),
      requireNumber(row, "id", "notifications row"),
    ]);
    retitled++;
  }
  return retitled;
}
