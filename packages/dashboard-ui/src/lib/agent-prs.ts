/** Wire types of `GET /api/agent-prs` (agent PR registry). */

import type { RunRecord } from "@/lib/api";

/** The most recent run on an agent PR (matched on the run's PR URL). */
export type AgentPrLatestRun = Pick<
  RunRecord,
  "id" | "origin" | "status" | "outcomeReason" | "startedAt" | "finishedAt"
>;

export interface AgentPrRecord {
  provider?: string;
  /** Code host the PR lives on, e.g. `https://gitlab.example.com`. */
  instanceUrl?: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  /** What the PR is about, from the task that produced it; absent when unknown. */
  title?: string;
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

/** Wire type of `GET /api/agent-prs/summary` (local state, never the code host). */
export interface AgentPrSummary {
  prUrl: string;
  state: "open" | "merged" | "closed";
  /** Merge time (epoch ms), when recorded. */
  mergedAt?: number;
  /** What the PR is about, from the task that produced it; absent when unknown. */
  title?: string;
  /** Latest run on this PR; absent when no run recorded its URL. */
  latestRun?: AgentPrLatestRun;
}

/** Why a listed file has no patch. */
export type PrDiffOmission =
  | "binary"
  | "no-content"
  | "too-large"
  | "budget"
  | "unavailable"
  /** A trial's diff names such a file only. */
  | "credentials";

export interface PrDiffFile {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Null when the code host gives no count. */
  additions: number | null;
  deletions: number | null;
  /** One-file unified diff in git format. */
  patch?: string;
  omitted?: PrDiffOmission;
}

/** Wire type of `GET /api/agent-prs/diff`. */
export type PrDiffResponse =
  | {
      available: true;
      prUrl: string;
      files: PrDiffFile[];
      /** Changed files in the PR, or null when the host does not say. */
      totalFiles: number | null;
      /** True when the PR has more files than are listed. */
      moreFiles: boolean;
    }
  | { available: false; prUrl: string; reason: string };

export interface PrComment {
  id: string;
  kind: "conversation" | "review" | "inline";
  author: string;
  createdAt: string;
  body: string;
  bodyTruncated?: boolean;
  path?: string;
  line?: number;
  outdated?: boolean;
  reviewState?: "approved" | "changes_requested" | "commented" | "dismissed";
}

/** Wire type of `GET /api/agent-prs/discussion`. */
export type PrDiscussionResponse =
  | {
      available: true;
      prUrl: string;
      /** Null when it could not be read. */
      description: string | null;
      descriptionTruncated: boolean;
      comments: PrComment[];
      commentsTruncated: boolean;
      /** Parts that could not be read. */
      errors: string[];
    }
  | { available: false; prUrl: string; reason: string };
