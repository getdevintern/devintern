/**
 * Dashboard view of the agent PR registry (`GET /api/agent-prs`): the wire
 * shape of one PR and the endpoint's query parsing.
 */

import type { CodeHostProvider } from "../code-host/index";
import type { RunRecord, RunStore } from "../state/run-recorder";
import type { AgentPr } from "../state/worker-state";
import { agentPrTitles } from "./agent-pr-titles";

/** The most recent run that touched a PR (matched on `runs.pr_url`). */
export interface AgentPrLatestRun {
  id: number;
  origin: RunRecord["origin"];
  status: RunRecord["status"];
  outcomeReason?: string;
  startedAt: number;
  finishedAt?: number;
}

/** One agent PR as served by `GET /api/agent-prs` (open or merged list). */
export interface AgentPrView {
  provider: CodeHostProvider;
  instanceUrl: string;
  projectId?: string;
  projectPath: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  /** What the PR is about, from the task that produced it; omitted when unknown. */
  title?: string;
  branch?: string;
  taskKey?: string;
  ticketUrl?: string;
  /** When the worker saw the PR merged (epoch ms); set only in the merged list. */
  mergedAt?: number;
  createdAt: number;
  updatedAt: number;
  /** Latest run whose PR URL matches this PR; omitted when there is none. */
  latestRun?: AgentPrLatestRun;
}

/** @deprecated Use {@link AgentPrView}; it also describes merged PRs. */
export type OpenAgentPrView = AgentPrView;

/** Most merged PRs `GET /api/agent-prs?state=merged` returns by default. */
export const DEFAULT_MERGED_PR_LIMIT = 50;
/** Upper bound accepted for the merged list's `limit` query param. */
export const MAX_MERGED_PR_LIMIT = 500;

export type AgentPrsQuery = { state: "open" } | { state: "merged"; limit: number };

/**
 * Parse `state` (open | merged, default open) and, for the merged list,
 * `limit` (1..500, default 50).
 */
export function parseAgentPrsQuery(params: URLSearchParams): AgentPrsQuery | { error: string } {
  const state = params.get("state") ?? "open";
  if (state === "open") return { state };
  if (state !== "merged") return { error: "state must be one of: open, merged" };
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? DEFAULT_MERGED_PR_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MERGED_PR_LIMIT) {
    return { error: `limit must be between 1 and ${MAX_MERGED_PR_LIMIT}` };
  }
  return { state, limit };
}

function toLatestRun(run: RunRecord): AgentPrLatestRun {
  return {
    id: run.id,
    origin: run.origin,
    status: run.status,
    ...(run.outcomeReason !== undefined ? { outcomeReason: run.outcomeReason } : {}),
    startedAt: run.startedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
  };
}

/**
 * Map a registry row to its dashboard wire shape.
 *
 * @param pr - Registry row
 * @param latestRun - Most recent run on the PR's URL, if any
 * @param title - Title of the task that produced the PR, if known
 */
function toAgentPrView(pr: AgentPr, latestRun?: RunRecord, title?: string): AgentPrView {
  return {
    provider: pr.provider,
    instanceUrl: pr.instanceUrl,
    projectId: pr.projectId,
    projectPath: pr.projectPath,
    repo: pr.repo,
    prNumber: pr.prNumber,
    prUrl: pr.webUrl,
    ...(title !== undefined ? { title } : {}),
    branch: pr.branch,
    taskKey: pr.taskKey,
    ticketUrl: pr.ticketUrl,
    ...(pr.mergedAt !== undefined ? { mergedAt: pr.mergedAt } : {}),
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    ...(latestRun ? { latestRun: toLatestRun(latestRun) } : {}),
  };
}

/**
 * Map registry rows to wire shape, attaching each PR's latest run and title
 * with one batched lookup each. A DB without a `runs` table (only the PR
 * registry written so far) yields PRs without them instead of failing the list.
 *
 * @param prs - Registry rows
 * @param runs - Run store to look the PRs up in
 * @param workspaceDir - Workspace whose config names the runs' repositories
 */
export function toAgentPrViews(
  prs: AgentPr[],
  runs: Pick<RunStore, "latestRunBy" | "describedRuns">,
  workspaceDir: string,
): AgentPrView[] {
  let latest = new Map<string, RunRecord>();
  let titles = new Map<string, string>();
  try {
    if (prs.length > 0)
      latest = runs.latestRunBy(
        "pr_url",
        prs.map((pr) => pr.webUrl),
      );
    titles = agentPrTitles(prs, runs, workspaceDir);
  } catch {
    // Missing runs table: list the PRs without activity or titles.
  }
  return prs.map((pr) => toAgentPrView(pr, latest.get(pr.webUrl), titles.get(pr.webUrl)));
}
