/** Wire types of `GET /api/agent-prs` (agent PR registry). */

import type { RunRecord } from "@/lib/api";

/** The most recent run on an agent PR (matched on the run's PR URL). */
export type AgentPrLatestRun = Pick<
  RunRecord,
  "id" | "origin" | "status" | "outcomeReason" | "startedAt" | "finishedAt"
>;

export interface AgentPrRecord {
  provider?: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  branch?: string;
  taskKey?: string;
  ticketUrl?: string;
  /** When the worker saw the PR merged (epoch ms); only in the merged list. */
  mergedAt?: number;
  createdAt: number;
  updatedAt: number;
  /** Latest run on this PR; absent when no run recorded its URL. */
  latestRun?: AgentPrLatestRun;
}

export interface AgentPrsResponse {
  prs: AgentPrRecord[];
}
