import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { FilterSelect } from "@/components/shared";
import { RunsTable, formatStarted } from "@/views/RunsView";
import type { RunOrigin, RunRecord } from "@/lib/api";
import { RUN_ORIGIN_LABELS } from "@/lib/run-origin";

const STARTED_AT = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 7,
    origin: "task",
    status: "succeeded",
    startedAt: STARTED_AT - HOUR,
    finishedAt: STARTED_AT,
    taskKey: "DEV-7",
    ...overrides,
  };
}

/** Index of a column header in the rendered header row, -1 when missing. */
function headerIndex(html: string, label: string): number {
  return html.indexOf(`>${label}<`);
}

test("columns read in scanning order: work, status, outcome, harness, started, duration", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, { runs: [run()], onOpenRun: () => {} }),
  );

  const labels = ["Work", "Status", "Outcome", "Harness", "Started", "Duration"];
  const indices = labels.map((label) => headerIndex(html, label));
  expect(indices.every((index) => index >= 0)).toBe(true);
  expect([...indices].sort((a, b) => a - b)).toEqual(indices);
});

test("no branch column: the branch is only a tooltip", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, { runs: [run({ branch: "feature/dev-7" })], onOpenRun: () => {} }),
  );

  expect(headerIndex(html, "Branch")).toBe(-1);
  expect(html).not.toContain(">feature/dev-7<");
});

test("failed and deferred runs surface the outcome reason; attempts show in the context line", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [
        {
          ...run({ status: "deferred", outcomeReason: "Agent usage limit reached" }),
          attempt: 7,
        },
      ],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain("Agent usage limit reached");
  expect(html).toContain("attempt 7");
});

test("formatStarted uses relative time for recent starts", () => {
  expect(formatStarted(STARTED_AT - 12 * 60_000, STARTED_AT)).toBe("12m ago");
  expect(formatStarted(STARTED_AT - 3 * HOUR, STARTED_AT)).toBe("3h ago");
  expect(formatStarted(STARTED_AT - 5_000, STARTED_AT)).toBe("just now");
});

test("started column shows the run start time; duration comes from finishedAt", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, { runs: [run()], onOpenRun: () => {}, now: STARTED_AT }),
  );

  expect(html).toContain(">Started<");
  expect(html).toContain("1h ago");
  expect(html).toContain("1h 0m");
});

test("in-progress runs show a placeholder duration; missing harness degrades to a dash", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [run({ finishedAt: undefined, harness: undefined })],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain(">…<");
  expect(html).toContain("–");
});

test("task key renders in the work column with a tracker link when available", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [run({ ticketUrl: "https://acme.atlassian.net/browse/DEV-7" })],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain("DEV-7");
  expect(html).toContain('href="https://acme.atlassian.net/browse/DEV-7"');
});

test("scheduled and manual runs display the automation id instead of the occurrence date string", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [
        run({
          origin: "scheduled",
          taskKey: "2026-09-01t09-30-00-000z",
          automationId: "nightly-tidy",
        }),
        run({
          origin: "manual",
          taskKey: "2026-09-01t10-00-00-000z",
          automationId: "nightly-tidy",
        }),
      ],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain("nightly-tidy");
  expect(html).not.toContain("2026-09-01t09-30-00-000z");
  expect(html).not.toContain("2026-09-01t10-00-00-000z");
});

test("legacy scheduled runs without an automation id fall back to the occurrence task key", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [run({ origin: "scheduled", taskKey: "2026-08-30t03-00-00-000z" })],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain("2026-08-30t03-00-00-000z");
});

test("pr mentions and conflict resolutions link the affected PR in the work column", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [
        run({
          origin: "pr_mention",
          taskKey: undefined,
          repo: "acme/widgets",
          prNumber: 42,
          prUrl: "https://github.com/acme/widgets/pull/42",
        }),
        run({
          origin: "conflict_resolution",
          taskKey: undefined,
          repo: "acme/widgets",
          prNumber: 43,
        }),
      ],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain("PR #42");
  expect(html).toContain('href="https://github.com/acme/widgets/pull/42"');
  expect(html).toContain("PR #43");
  expect(html).toContain('href="https://github.com/acme/widgets/pull/43"');
});

test("an in-progress task run shows no PR link or text before a PR exists", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [run({ status: "in_progress", finishedAt: undefined })],
      onOpenRun: () => {},
    }),
  );

  expect(html).not.toContain("PR #");
  expect(html).not.toContain("<a ");
});

test("the PR link appears in the result column once the run actually created one", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [
        run({
          status: "succeeded",
          prNumber: 9,
          prUrl: "https://github.com/acme/widgets/pull/9",
        }),
      ],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain('href="https://github.com/acme/widgets/pull/9"');
});

test("filter select trigger shows the filter name and the current selection", () => {
  type StatusFilter = "all" | "in_progress" | "failed";
  const STATUS_OPTIONS: readonly StatusFilter[] = ["all", "in_progress", "failed"];
  const html = renderToStaticMarkup(
    createElement(FilterSelect<StatusFilter>, {
      label: "Status",
      options: STATUS_OPTIONS,
      value: "all",
      onChange: () => {},
    }),
  );

  expect(html).toContain("Status");
  expect(html).toContain(">all<");
});

test("filter select trigger shows the formatted non-default selection", () => {
  type OriginFilter = RunOrigin | "all";
  const ORIGIN_OPTIONS: readonly OriginFilter[] = ["all", "task", "pr_mention"];
  const html = renderToStaticMarkup(
    createElement(FilterSelect<OriginFilter>, {
      label: "Origin",
      options: ORIGIN_OPTIONS,
      value: "task",
      formatLabel: (option) => (option === "all" ? "all" : RUN_ORIGIN_LABELS[option]),
      onChange: () => {},
    }),
  );

  expect(html).toContain("Origin");
  expect(html).toContain("Tracker task");
});

test("earlier attempts fold under the newest run behind a collapsed toggle", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [
        run({ id: 3, attempt: 3, status: "succeeded" }),
        run({ id: 2, attempt: 2, status: "failed", outcomeReason: "Tests failed" }),
        run({ id: 1, attempt: 1, status: "deferred", outcomeReason: "Usage limit" }),
      ],
      onOpenRun: () => {},
    }),
  );

  expect(html).toContain("2 earlier");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("Tests failed");
  expect(html).not.toContain("Attempt 2");
});

test("formatStarted shows yesterday's time without a leading zero, like the overview", () => {
  const now = new Date(2026, 10, 13, 12, 0, 0).getTime();
  const yesterday = new Date(2026, 10, 12, 9, 25, 0).getTime();
  const time = new Date(yesterday).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });

  expect(formatStarted(yesterday, now)).toBe(`Yesterday ${time}`);
  expect(time.startsWith("0")).toBe(false);
});

test("rows show the task title when there is one", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, {
      runs: [run({ taskTitle: "Pin provider versions" }), run({ id: 8, taskKey: "DEV-8" })],
      onOpenRun: () => {},
    }),
  );
  // Once in the table, once in the narrow-screen list.
  expect(html.split(">Pin provider versions<")).toHaveLength(3);
});

test("a search result names a match its row does not show", () => {
  const html = (search: string) =>
    renderToStaticMarkup(
      createElement(RunsTable, {
        runs: [run({ branch: "feature/dev-7-login", taskTitle: "Sign in with SSO", prNumber: 12 })],
        onOpenRun: () => {},
        search,
      }),
    );
  expect(html("login")).toContain(">Branch feature/dev-7-login<");
  for (const shown of ["DEV-7", "sso", "#12"]) expect(html(shown)).not.toContain(">Branch ");
});

/** The Outcome cell text: title of each rendered copy (table, then phone list). */
function outcomeTitles(overrides: Partial<RunRecord>): (string | undefined)[] {
  const html = renderToStaticMarkup(
    createElement(RunsTable, { runs: [run(overrides)], onOpenRun: () => {} }),
  );
  return [...html.matchAll(/<span class="min-w-0 text-\[0\.8125rem\][^>]*title="([^"]*)"/g)].map(
    (match) => match[1],
  );
}

test.each<[string, NonNullable<RunRecord["delivered"]>]>([
  ["Started 10 tasks", { tasks: 10 }],
  ["Started 1 task", { tasks: 1 }],
  ["Filed 3 tickets", { tickets: 3 }],
  ["Filed 1 ticket", { tickets: 1 }],
  ["1 suggestion", { suggestions: 1 }],
  ["Started 2 tasks, 1 suggestion", { tasks: 2, suggestions: 1 }],
  ["Started 1 task, filed 2 tickets, 3 suggestions", { tasks: 1, tickets: 2, suggestions: 3 }],
])("a succeeded run without a PR says %p", (text, delivered) => {
  expect(outcomeTitles({ delivered, outcomeReason: "noop: main is green" })).toEqual([text, text]);
});

test("a succeeded run that delivered nothing shows its reason, else the dash", () => {
  const reason = "Nothing to change: Main is green in CI";
  expect(outcomeTitles({ outcomeReason: "noop: main is green in CI" })).toEqual([reason, reason]);
  expect(outcomeTitles({})).toEqual([]);
  const html = renderToStaticMarkup(
    createElement(RunsTable, { runs: [run()], onOpenRun: () => {} }),
  );
  expect(html).toContain(">–</span>");
});

test("the outcome is cut to one line in the table and to two on phones", () => {
  const html = renderToStaticMarkup(
    createElement(RunsTable, { runs: [run({ delivered: { tasks: 2 } })], onOpenRun: () => {} }),
  );
  const classes = [...html.matchAll(/class="([^"]*)" title="Started 2 tasks"/g)].map((m) => m[1]);
  expect(classes).toHaveLength(2);
  expect(classes[0]).toContain("truncate");
  expect(classes[1]).toContain("line-clamp-2");
});

test("a partly done run keeps that text first", () => {
  const [text] = outcomeTitles({
    outcomeReason: "partial: two files are left",
    delivered: { tasks: 2 },
  });
  expect(text).toBe("Partly done: Two files are left · Started 2 tasks");
});

test("a run with a PR keeps its link and adds only what it delivered", () => {
  const pr = { prNumber: 9, prUrl: "https://github.com/acme/widgets/pull/9" };
  expect(outcomeTitles({ ...pr, outcomeReason: "Opened a PR" })).toEqual([]);
  const overrides = { ...pr, delivered: { tasks: 2 } };
  expect(outcomeTitles(overrides)).toEqual(["Started 2 tasks", "Started 2 tasks"]);
  const html = renderToStaticMarkup(
    createElement(RunsTable, { runs: [run(overrides)], onOpenRun: () => {} }),
  );
  expect(html).toContain(`href="${pr.prUrl}"`);
});

test("a trial and an unsuccessful run do not say what they delivered", () => {
  const delivered = { suggestions: 2 };
  expect(outcomeTitles({ trial: true, delivered })).toEqual([]);
  expect(outcomeTitles({ trial: true, delivered, outcomeReason: "Read 3 files" })[0]).toBe(
    "Read 3 files",
  );
  for (const status of ["failed", "escalated", "deferred"] as const) {
    expect(outcomeTitles({ status, delivered, outcomeReason: "Stopped" })[0]).toBe("Stopped");
  }
  expect(outcomeTitles({ status: "in_progress", step: "verify", delivered })[0]).toBe(
    "Step: verify",
  );
});
