/** The period of `devintern worker report`: whole local days in one timezone. */

import { hostTimeZone, isValidTimeZone } from "../state/run-activity";

const DEFAULT_DAYS = 30;
const DAY_MS = 86_400_000;

export interface ReportPeriod {
  /** First and last day, `YYYY-MM-DD`, both included. */
  since: string;
  until: string;
  /** `YYYY-MM` when the period was asked for as a month. */
  month?: string;
  /** IANA zone the days are in. */
  timezone: string;
  /** The last day is over, so what is open now says nothing about the period. */
  ended: boolean;
}

export interface PeriodFlags {
  month?: string;
  since?: string;
  until?: string;
  tz?: string;
}

/** The calendar day (`YYYY-MM-DD`) of a time in `timeZone`. */
export function dayFormatter(timeZone: string): (time: number) => string {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (time) => {
    const parts = new Map(format.formatToParts(time).map((part) => [part.type, part.value]));
    return `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`;
  };
}

/** Whether `text` is a real `YYYY-MM-DD` date. */
function isDay(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(text);
}

/** The day `days` after a `YYYY-MM-DD` one. */
function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function lastDayOfMonth(month: string): string {
  const [year = 0, number = 0] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
}

/** Resolve the period flags, or say in one sentence what is wrong with them. */
export function resolveReportPeriod(
  { month, since, until, tz }: PeriodFlags,
  now: number,
): { ok: true; period: ReportPeriod } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  const timezone = tz ?? hostTimeZone();
  if (!isValidTimeZone(timezone)) {
    return fail(`--tz must be an IANA timezone such as Europe/Berlin (got "${timezone}")`);
  }
  const today = dayFormatter(timezone)(now);
  const period = (from: string, to: string, name?: string) => ({
    ok: true as const,
    period: {
      since: from,
      until: to,
      ...(name ? { month: name } : {}),
      timezone,
      ended: to < today,
    },
  });

  if (month !== undefined) {
    if (since !== undefined || until !== undefined) {
      return fail("--month cannot be combined with --since or --until");
    }
    const first = `${month}-01`;
    if (!isDay(first)) return fail(`--month must be a month as YYYY-MM (got "${month}")`);
    if (first > today) return fail(`--month ${month} has not started yet`);
    return period(first, lastDayOfMonth(month), month);
  }
  if (since === undefined) {
    if (until !== undefined) return fail("--until needs --since");
    return period(addDays(today, 1 - DEFAULT_DAYS), today);
  }
  for (const [flag, day] of [
    ["--since", since],
    ["--until", until],
  ] as const) {
    if (day !== undefined && !isDay(day)) {
      return fail(`${flag} must be a date as YYYY-MM-DD (got "${day}")`);
    }
  }
  if (since > today) return fail(`--since ${since} is in the future`);
  const last = until ?? today;
  if (last < since) return fail(`--until ${last} is before --since ${since}`);
  return period(since, last);
}
