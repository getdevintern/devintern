/**
 * A schedule as a person picks it (how often, which day, what time), and back
 * to the cron expression or interval the worker reads.
 */

export const FREQUENCIES = ["daily", "weekdays", "weekly", "monthly", "custom"] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export interface ScheduleForm {
  frequency: Frequency;
  /** 0 (Sunday) to 6; used by `weekly` and `monthly` (its first such day). */
  day: number;
  /** `HH:MM`. */
  time: string;
  /** Cron expression or interval, used by `custom`. */
  custom: string;
}

const pad = (value: string) => value.padStart(2, "0");

/** The form for a schedule; one the pickers cannot express is `custom`. */
export function scheduleToForm(schedule: string): ScheduleForm {
  const form: ScheduleForm = { frequency: "custom", day: 1, time: "08:00", custom: schedule };
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-6](?:#1)?)$/.exec(schedule);
  if (!match) return form;
  const [, minute = "", hour = "", weekday = ""] = match;
  if (Number(minute) > 59 || Number(hour) > 23) return form;
  form.time = `${pad(hour)}:${pad(minute)}`;
  if (weekday === "*") return { ...form, frequency: "daily" };
  if (weekday === "1-5") return { ...form, frequency: "weekdays" };
  const frequency = weekday.endsWith("#1") ? "monthly" : "weekly";
  return { ...form, frequency, day: Number(weekday[0]) };
}

/** The cron expression or interval of a form; empty while its time is not filled in. */
export function formToSchedule({ frequency, day, time, custom }: ScheduleForm): string {
  if (frequency === "custom") return custom.trim();
  const [hour, minute] = time.split(":").map(Number);
  if (hour === undefined || minute === undefined || Number.isNaN(hour + minute)) return "";
  const weekday = { daily: "*", weekdays: "1-5", weekly: `${day}`, monthly: `${day}#1` }[frequency];
  return `${minute} ${hour} * * ${weekday}`;
}
