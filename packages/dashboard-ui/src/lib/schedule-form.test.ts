import { expect, test } from "bun:test";

import { formToSchedule, scheduleToForm } from "@/lib/schedule-form";

test("schedules the pickers can express survive the round trip", () => {
  const cases = {
    "0 7 * * *": { frequency: "daily", time: "07:00" },
    "30 18 * * 1-5": { frequency: "weekdays", time: "18:30" },
    "0 8 * * 0": { frequency: "weekly", day: 0 },
    "5 8 * * 1#1": { frequency: "monthly", day: 1, time: "08:05" },
  } as const;
  for (const [schedule, form] of Object.entries(cases)) {
    expect(scheduleToForm(schedule)).toMatchObject(form);
    expect(formToSchedule(scheduleToForm(schedule))).toBe(schedule);
  }
});

test("anything else is custom and kept as written", () => {
  for (const schedule of ["6h", "*/5 * * * *", "0 8 1 * *", "0 8 * * 1#2", "0 25 * * *", ""]) {
    expect(scheduleToForm(schedule).frequency).toBe("custom");
    expect(formToSchedule(scheduleToForm(schedule))).toBe(schedule);
  }
});

test("a cleared time gives no schedule", () => {
  expect(formToSchedule({ ...scheduleToForm("0 7 * * *"), time: "" })).toBe("");
});
