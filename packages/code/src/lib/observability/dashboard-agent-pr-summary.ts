/**
 * `GET /api/agent-prs/summary`: what one agent PR is about, its state, and the
 * worker's latest run on it. Read from local state only, so the diff page can
 * head itself while, or even though, the code host cannot be read.
 */

import type { AgentPrLatestRun, AgentPrView } from "./dashboard-agent-prs";
import type { DashboardData } from "./dashboard-data";
import { parseAgentPrIdentity } from "./dashboard-pr-diff";
import { badRequest } from "./dashboard-responses";
import type { ApiResponse } from "./dashboard-responses";
import type { RunPrView } from "./dashboard-run-pr";

/** Body of a successful `GET /api/agent-prs/summary`. */
export interface AgentPrSummary {
  prUrl: string;
  state: RunPrView["state"];
  /** When the PR merged (epoch ms); omitted when not merged or not recorded. */
  mergedAt?: number;
  /** What the PR is about, from the task that produced it; omitted when unknown. */
  title?: string;
  /** Latest run on this PR; omitted when no run recorded its URL. */
  latestRun?: AgentPrLatestRun;
}

export function toAgentPrSummary(view: AgentPrView, state: RunPrView["state"]): AgentPrSummary {
  return {
    prUrl: view.prUrl,
    state,
    ...(state === "merged" && view.mergedAt !== undefined ? { mergedAt: view.mergedAt } : {}),
    ...(view.title !== undefined ? { title: view.title } : {}),
    ...(view.latestRun ? { latestRun: view.latestRun } : {}),
  };
}

/**
 * @param data - Dashboard data source (registry and run history)
 * @param params - `provider`, `repo`, `number`, optional `instance`
 */
export function handleAgentPrSummary(data: DashboardData, params: URLSearchParams): ApiResponse {
  const identity = parseAgentPrIdentity(params);
  if (!identity) return badRequest("provider, repo, and a positive number are required");
  const summary = data.getAgentPrSummary(identity);
  return summary
    ? { status: 200, body: summary }
    : { status: 404, body: { error: "no such agent PR" } };
}
