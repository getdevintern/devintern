/** Plan notifications open the plan in the current dashboard; other links are unchanged. */

import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { NotificationRecord } from "@/lib/api-notifications";
import { NotificationLinks } from "./NotificationParts";
import { NotificationSummaryList, summaryHref } from "./NotificationSummaryList";
import { ESCALATION_GROUP, NOW } from "./notification-fixtures.test-helpers";
import { planLinkHash } from "./plan-link";

function planRow(url?: string, overrides: Partial<NotificationRecord> = {}): NotificationRecord {
  return {
    id: 9,
    kind: "plan_question",
    severity: "high",
    groupKey: "plan_question:7",
    subject: "plan-question:7",
    count: 1,
    title: 'Plan "Checkout" has a question',
    links: [{ label: "Checkout", ...(url ? { url } : {}) }],
    createdAt: NOW,
    updatedAt: NOW,
    muted: false,
    ...overrides,
  };
}

const linksHtml = (row: NotificationRecord) =>
  renderToStaticMarkup(<NotificationLinks notification={row} />);

for (const kind of ["plan_question", "plan_blocked", "plan_report"] as const) {
  for (const origin of ["http://localhost:4400", "https://box.tailnet.ts.net:8443"]) {
    test(`${kind} linked at ${origin} opens the plan in this dashboard`, () => {
      const row = planRow(`${origin}/#/plans/plan_1`, { kind });
      const html = linksHtml(row);
      expect(html).toContain('href="#/plans/plan_1"');
      expect(html).not.toContain("target=");
      expect(html).not.toContain("<svg");
      const summary = renderToStaticMarkup(
        <NotificationSummaryList label="Needs you" notifications={[row]} now={NOW} />,
      );
      expect(summary).toContain('href="#/plans/plan_1"');
      expect(summary).not.toContain("target=");
    });
  }
}

test("a question without a URL keeps the inbox link and plain label", () => {
  const row = planRow();
  expect(summaryHref(row)).toBe("#/inbox");
  expect(linksHtml(row)).not.toContain("<a");
});

test("a blocked or report row without a URL is found by its subject", () => {
  const blocked = planRow(undefined, { kind: "plan_blocked", subject: "plan:plan_1" });
  const report = planRow(undefined, { kind: "plan_report", subject: "plan-report:plan_1" });
  expect(summaryHref(blocked)).toBe("#/plans/plan_1");
  expect(summaryHref(report)).toBe("#/plans/plan_1");
});

test("a non-plan URL on a plan row stays external", () => {
  const row = planRow("https://github.com/acme/web/pull/3");
  const html = linksHtml(row);
  expect(html).toContain('href="https://github.com/acme/web/pull/3"');
  expect(html).toContain('target="_blank"');
  expect(html).toContain("<svg");
  expect(summaryHref(row)).toBe("#/inbox");
});

test("only valid plan routes of http(s) URLs on plan kinds are in-app", () => {
  expect(planLinkHash("plan_question", "http://localhost:4400/#/plans")).toBeNull();
  expect(planLinkHash("plan_question", "http://localhost:4400/#/plans/%E0%A4%A")).toBeNull();
  expect(planLinkHash("plan_question", "http://localhost:4400/#/runs/3")).toBeNull();
  expect(planLinkHash("plan_question", "javascript:alert(1)#/plans/plan_1")).toBeNull();
  expect(planLinkHash("pr_opened", "http://localhost:4400/#/plans/plan_1")).toBeNull();
});

test("a run notification is unchanged", () => {
  expect(summaryHref(ESCALATION_GROUP)).toBe("#/runs/30");
  const html = linksHtml(ESCALATION_GROUP);
  expect(html).toContain('href="#/runs/30"');
  expect(html).toContain('href="https://linear.app/acme/issue/PRD-214"');
  expect(html).toContain('target="_blank"');
});
