/** The advisor's inbox row: one for all open warnings, none for anything else. */

import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";

import { NotificationHarness } from "@/components/notifications/notification-fixtures.test-helpers";
import {
  DAY,
  DISMISSED_FINDING,
  finding,
  INFO_FINDING,
  report,
  RESOLVED_FINDING,
  SCHEDULE_FINDING,
} from "@/components/overview/advisor-fixtures.test-helpers";
import { ADVISOR_URL } from "@/lib/api-advisor";
import type { AdvisorFinding } from "@/lib/api-advisor";
import { InboxView } from "@/views/InboxView";

let page: NotificationHarness;

afterEach(async () => {
  await page.close();
});

/** Render the inbox with no notifications and these findings; null fails the read. */
async function renderInbox(findings: AdvisorFinding[] | null): Promise<void> {
  page = new NotificationHarness([]);
  const notifications = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    String(input) !== ADVISOR_URL
      ? notifications(input, init)
      : findings
        ? Response.json(report({ findings }))
        : Response.json({ error: "locked" }, { status: 500 })) as unknown as typeof fetch;
  await page.render(createElement(InboxView));
}

const rows = () => [...page.body.querySelectorAll('[data-slot="inbox-advisor"]')];

test("several warnings share one row that leads to the Overview", async () => {
  await renderInbox([finding(), SCHEDULE_FINDING, INFO_FINDING, DISMISSED_FINDING]);
  expect(rows()).toHaveLength(1);
  const [row] = rows();
  expect(row?.getAttribute("href")).toBe("#/");
  expect(row?.textContent).toContain("The advisor found 2 recurring problems");
  expect(row?.textContent).toContain(`${finding().title} · ${SCHEDULE_FINDING.title}`);
  expect(row?.textContent).not.toContain("retro");
  expect(page.body.textContent).not.toContain("Nothing needs you");

  await page.click(page.button("All"));
  expect(rows()).toHaveLength(1);
  await page.click(page.button("Activity"));
  expect(rows()).toHaveLength(0);
  expect(page.body.textContent).toContain("No recent activity");
});

test("one warning reads in the singular, and a long list is counted", async () => {
  await renderInbox([finding()]);
  expect(rows()[0]?.textContent).toContain("The advisor found a recurring problem");
  await page.close();
  await renderInbox(Array.from({ length: 5 }, (_, i) => finding({ key: `verify-loops:${i}` })));
  expect(rows()).toHaveLength(1);
  expect(rows()[0]?.textContent).toContain("· 2 more");
});

test("the row's time is the newest opening, or New while one is not stored", async () => {
  const openedAt = Date.now() - 2 * DAY;
  const older = finding({ openedAt: openedAt - 3 * DAY });
  await renderInbox([older, { ...SCHEDULE_FINDING, openedAt }]);
  expect(rows()[0]?.querySelector("time")?.textContent).toBe("2d ago");
  await page.close();
  await renderInbox([older, { ...SCHEDULE_FINDING, openedAt: undefined }]);
  expect(rows()[0]?.querySelector("time")).toBeNull();
  expect(rows()[0]?.textContent).toEndWith("New");
});

test("info, dismissed and resolved findings, or a failed read, add no row", async () => {
  await renderInbox([INFO_FINDING, DISMISSED_FINDING, RESOLVED_FINDING]);
  expect(rows()).toHaveLength(0);
  expect(page.body.textContent).toContain("Nothing needs you");
  await page.close();
  await renderInbox(null);
  expect(rows()).toHaveLength(0);
  expect(page.body.textContent).toContain("Nothing needs you");
});
