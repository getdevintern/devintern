/** The inbox's Suggestions section: rows and links, the hidden count, and the empty case. */

import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";

import { NotificationHarness } from "@/components/notifications/notification-fixtures.test-helpers";
import type { OpenRunSuggestion, OpenSuggestionsResponse } from "@/lib/api-suggestions";
import { InboxView } from "@/views/InboxView";

let page: NotificationHarness;

afterEach(async () => {
  await page.close();
});

function suggestion(runId: number, title: string): OpenRunSuggestion {
  return {
    runId,
    id: `${runId}-0`,
    kind: "config",
    title,
    body: "Evidence.",
    repo: "acme/web",
    status: "open",
    automationId: "nightly-audit",
    startedAt: Date.now() - 3_600_000,
  };
}

/** Render the inbox with no notifications and the given suggestions answer. */
async function renderInbox(body: OpenSuggestionsResponse): Promise<void> {
  page = new NotificationHarness([]);
  const notifications = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    String(input) === "/api/suggestions"
      ? Response.json(body)
      : notifications(input, init)) as unknown as typeof fetch;
  await page.render(createElement(InboxView));
}

const section = () => page.body.querySelector('[aria-labelledby="inbox-suggestions-heading"]');

test("lists open suggestions under an empty list, linking each to its run", async () => {
  await renderInbox({
    suggestions: [suggestion(37, "Tighten the schedule"), suggestion(12, "Add a test")],
    total: 2,
  });
  expect(page.body.textContent).toContain("Nothing needs you");
  expect(section()?.textContent).toContain("Suggestions (2)");
  const rows = [...(section()?.querySelectorAll("a") ?? [])];
  expect(rows.map((row) => row.getAttribute("href"))).toEqual(["#/runs/37", "#/runs/12"]);
  for (const text of ["Tighten the schedule", "Config", "acme/web", "nightly-audit", "1h"]) {
    expect(rows[0]?.textContent).toContain(text);
  }
  expect(section()?.textContent).not.toContain("not shown");

  await page.click(page.button("All"));
  expect(section()).not.toBeNull();
  await page.click(page.button("Activity"));
  expect(section()).toBeNull();
});

test("says how many suggestions are not shown", async () => {
  await renderInbox({ suggestions: [suggestion(37, "Tighten the schedule")], total: 4 });
  expect(section()?.textContent).toContain("Suggestions (4)");
  expect(section()?.textContent).toContain("3 more open suggestions are not shown.");
});

test("renders nothing when there are none", async () => {
  await renderInbox({ suggestions: [], total: 0 });
  expect(section()).toBeNull();
  expect(page.body.textContent).not.toContain("Suggestions");
});
