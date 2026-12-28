/** Page names, shared by the topbar heading and the browser title. */

import type { Route } from "@/lib/routes";

/** The section each view belongs to, as shown in the topbar. */
export const pageTitles: Record<Route["view"], string> = {
  overview: "Overview",
  runs: "Runs",
  run: "Runs",
  automations: "Automations",
  automation: "Automations",
  prs: "Pull requests",
  "pr-diff": "Pull requests",
  stats: "Statistics",
  logs: "Worker logs",
  workspace: "Workspace",
  inbox: "Inbox",
  plans: "Orchestrator",
  plan: "Orchestrator",
};

/** The route's part of the title, most specific first. */
function titleParts(route: Route): string[] {
  const section = pageTitles[route.view];
  switch (route.view) {
    case "run":
      return [`Run #${route.id}`];
    case "pr-diff":
      return [`${route.target.repo} #${route.target.number}`];
    case "automation":
    case "plan":
      return [route.id, section];
    default:
      return [section];
  }
}

/** `document.title` for a route, e.g. `log-triage · Automations · DevIntern`. */
export function documentTitle(route: Route): string {
  return [...titleParts(route), "DevIntern"].join(" · ");
}
