import { expect, test } from "bun:test";

import { documentTitle, pageTitles } from "@/lib/page-title";
import { parseHash } from "@/lib/routes";
import type { Route } from "@/lib/routes";

/** One hash per view, so a new route needs a title here to compile. */
const EXPECTED: Record<Route["view"], [hash: string, title: string]> = {
  overview: ["#/", "Overview · DevIntern"],
  runs: ["#/runs?status=failed&page=2", "Runs · DevIntern"],
  run: ["#/runs/162", "Run #162 · DevIntern"],
  automations: ["#/automations", "Automations · DevIntern"],
  automation: ["#/automations/log-triage", "log-triage · Automations · DevIntern"],
  prs: ["#/prs", "Pull requests · DevIntern"],
  "pr-diff": [
    "#/prs/diff?provider=github&repo=acme%2Fapi&number=4423",
    "acme/api #4423 · DevIntern",
  ],
  stats: ["#/stats", "Statistics · DevIntern"],
  logs: ["#/logs", "Worker logs · DevIntern"],
  workspace: ["#/workspace", "Workspace · DevIntern"],
  inbox: ["#/inbox", "Inbox · DevIntern"],
  plans: ["#/plans", "Orchestrator · DevIntern"],
  plan: ["#/plans/plan_1", "plan_1 · Orchestrator · DevIntern"],
};

test.each(Object.entries(EXPECTED))("%s has its own title", (view, [hash, title]) => {
  const route = parseHash(hash);
  expect(route.view).toBe(view as Route["view"]);
  expect(documentTitle(route)).toBe(title);
});

test("no two routes share a title", () => {
  const titles = Object.values(EXPECTED).map(([, title]) => title);
  expect(new Set(titles).size).toBe(Object.keys(pageTitles).length);
});

test("an unknown hash gets the overview title", () => {
  expect(documentTitle(parseHash("#/no-such-page"))).toBe("Overview · DevIntern");
});
