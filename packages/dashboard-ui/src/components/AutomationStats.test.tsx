import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AutomationStatsSection } from "@/components/AutomationStats";
import type { AutomationStats } from "@/lib/api-stats";
import { parseHash } from "@/lib/routes";

function row(id: string, overrides: Partial<AutomationStats> = {}): AutomationStats {
  return {
    id,
    runs: 1,
    failed: 0,
    escalated: 0,
    prs: 0,
    mergedPrs: 0,
    tasks: 0,
    runMs: 60_000,
    ...overrides,
  };
}

function render(rows: AutomationStats[] | undefined): string {
  return renderToStaticMarkup(createElement(AutomationStatsSection, { rows }));
}

test("shows every value of an automation, in the table and in the stacked list", () => {
  const html = render([
    row("nightly", {
      runs: 40,
      failed: 2,
      escalated: 12,
      prs: 16,
      mergedPrs: 9,
      tasks: 107,
      runMs: 56_160_000,
    }),
  ]);
  for (const text of [">40<", "2 failed · 12 escalated", ">16<", "9 merged", ">107<", "15h 36m"]) {
    expect(html.split(text)).toHaveLength(3);
  }
});

test("leaves out failures, escalations, and merges when there is nothing to say", () => {
  const html = render([row("quiet")]);
  expect(html).not.toContain("failed");
  expect(html).not.toContain("escalated");
  expect(html).not.toContain("merged");
  expect(render([row("open-pr", { prs: 1 })])).toContain("0 merged");
});

test("keeps the order of the server and links each automation to its runs", () => {
  const html = render([row("b & c"), row("a")]);
  const targets = [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => parseHash(href ?? ""));
  const runsOf = (search: string) => ({ view: "runs", query: { search } });
  expect(targets).toEqual([runsOf("b & c"), runsOf("a"), runsOf("b & c"), runsOf("a")] as never);
});

test("is absent without automation runs, or when the server sends none", () => {
  expect(render(undefined)).toBe("");
  expect(render([])).toBe("");
});
