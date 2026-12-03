import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { RunRecord, RunStageRecord } from "@/lib/api";
import { stepDetail } from "@/lib/task-activity";
import { liveStep } from "./live-step";
import { Timeline } from "./Timeline";

const NOW = 1_000_000_000;
const MIN = 60_000;

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 38,
    origin: "task",
    status: "in_progress",
    startedAt: NOW - 24 * MIN,
    step: "auto-review",
    stepStartedAt: NOW - 3 * MIN,
    stepActive: true,
    ...overrides,
  };
}

function stage(overrides: Partial<RunStageRecord>): RunStageRecord {
  return {
    id: 1,
    runId: 38,
    stage: "verify",
    status: "succeeded",
    summary: "Tests pass.",
    createdAt: NOW - 4 * MIN,
    ...overrides,
  };
}

test("an active step gets its Overview label and the time since it started", () => {
  const r = run();
  expect(liveStep(r, [stage({})], NOW)).toEqual({
    label: "Auto-review",
    active: true,
    elapsed: "3m",
  });
  // Same wording as Overview's Active work row, apart from the clock.
  expect(stepDetail(r, NOW)).toBe("Auto-review · 3m");
});

test("between steps names the step it follows, without a clock", () => {
  expect(liveStep(run({ stepActive: false }), [stage({})], NOW)).toEqual({
    label: "Between steps, after auto-review",
    active: false,
  });
});

test("a repair round is labelled with its number", () => {
  const step = liveStep(run({ step: "__repair-2" }), [stage({})], NOW);
  expect(step?.label).toBe("Repair 2");
  expect(step?.active).toBe(true);
});

test("a run without a step, or one that finished, has no live step", () => {
  expect(liveStep(run({ step: undefined }), [], NOW)).toBeUndefined();
  expect(liveStep(run({ status: "failed" }), [], NOW)).toBeUndefined();
});

test("a step whose stage row was written after it started is not shown twice", () => {
  const recorded = stage({ id: 2, stage: "auto_review", createdAt: NOW - MIN });
  expect(liveStep(run(), [stage({}), recorded], NOW)).toBeUndefined();
  // A verify row from an earlier round does not hide the current verify step.
  const earlier = stage({ createdAt: NOW - 10 * MIN });
  expect(liveStep(run({ step: "verify" }), [earlier], NOW)?.label).toBe("Verify");
  // Without a start time, only a matching latest row counts as recorded.
  expect(liveStep(run({ stepStartedAt: undefined }), [recorded], NOW)).toBeUndefined();
});

test("the timeline ends with the live step, after the finished stages", () => {
  const html = renderToStaticMarkup(createElement(Timeline, { run: run(), stages: [stage({})] }));
  expect(html).toContain("Verification");
  expect(html.indexOf("Auto-review")).toBeGreaterThan(html.indexOf("Verification"));
  expect(html).toContain('data-live-step="active"');
  expect(html).not.toContain("No stages recorded");
});

test("a run without a step renders its stages as before", () => {
  const html = renderToStaticMarkup(
    createElement(Timeline, { run: run({ step: undefined }), stages: [stage({})] }),
  );
  expect(html).not.toContain("data-live-step");
});
