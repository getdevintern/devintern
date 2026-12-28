/**
 * The `agent_prs` registry row as the rest of DevIntern sees it ({@link AgentPr}),
 * its decoding from SQLite, and the shared SQL for closing a row. Split out of
 * `worker-state.ts` (the store), which re-exports these types.
 */

import type { CodeHostProvider } from "../code-host/index";
import {
  optionalEnum,
  optionalNumber,
  optionalString,
  parseRowObject,
  requireEnum,
  requireNumber,
  requireString,
} from "./row-parse";

export type AgentPrState = "open" | "closed";

/**
 * Why a closed agent PR left the open state: `merged`, or `closed` without
 * merging. Unset while open, and for rows closed by a path that could not tell
 * (e.g. a foreign-repo sweep or an inaccessible PR): callers that must know
 * (merged-mode task dependencies) ask the code host and record the answer.
 */
export type AgentPrCloseReason = "merged" | "closed";

const AGENT_PR_CLOSE_REASONS = [
  "merged",
  "closed",
] as const satisfies readonly AgentPrCloseReason[];

const AGENT_PR_STATES = ["open", "closed"] as const satisfies readonly AgentPrState[];
const CODE_HOST_PROVIDERS = [
  "github",
  "gitlab",
  "bitbucket",
] as const satisfies readonly CodeHostProvider[];

export interface AgentPr {
  provider: CodeHostProvider;
  instanceUrl: string;
  projectId?: string;
  projectPath: string;
  changeNumber: number;
  webUrl: string;
  /** @deprecated Use `projectPath`. Retained for GitHub polling compatibility. */
  repo: string; // owner/repo
  /** @deprecated Use `changeNumber`. Retained for GitHub polling compatibility. */
  prNumber: number;
  branch?: string;
  taskKey?: string;
  /**
   * Tracker ticket link, derived from the tracker configured when the PR was
   * created and frozen here. The dashboard replays it verbatim, so switching
   * `TASK_TRACKER` later (or running the dashboard without tracker env) never
   * breaks links for already-created PRs.
   */
  ticketUrl?: string;
  state: AgentPrState;
  /** Set once the PR is known to be closed; see {@link AgentPrCloseReason}. */
  closeReason?: AgentPrCloseReason;
  /**
   * When the PR merged (epoch ms): the host-reported merge time when known,
   * else when the worker first recorded the merge. Absent for open PRs, PRs
   * closed without merging, and rows closed before merges were recorded.
   */
  mergedAt?: number;
  createdAt: number;
  /** Last change while open; once closed, when the worker first saw it closed (epoch ms). */
  updatedAt: number;
}

/**
 * Merge facts a code host reports in a PR payload. Unlike
 * {@link AgentPr.mergedAt} (when the worker first noticed), these come from
 * the host, so they order merges correctly.
 */
export interface AgentPrMergeDetails {
  /** When the host merged the PR (epoch ms). */
  mergedAt?: number;
  /** The branch the PR merged into (its base ref at merge time). */
  mergedInto?: string;
  /**
   * Whether {@link mergedInto} is the repo's default branch, when the host
   * payload names the default branch (GitHub does; GitLab MR payloads do not).
   */
  mergedIntoDefault?: boolean;
  /** Lines the PR added plus removed. */
  changedLines?: number;
}

/** SQL parameters for `host_merged_at`, `merged_into`, `merged_into_default`, `changed_lines`. */
export function mergeDetailParams(merge: AgentPrMergeDetails): Array<number | string | null> {
  return [
    merge.mergedAt ?? null,
    merge.mergedInto ?? null,
    merge.mergedIntoDefault === undefined ? null : merge.mergedIntoDefault ? 1 : 0,
    merge.changedLines ?? null,
  ];
}

/**
 * `SET` assignments that close an `agent_prs` row, keeping an earlier close
 * reason and merge facts when the caller cannot supply them. A row that is
 * already closed keeps its `updated_at`: on a closed row that is when the
 * worker first saw it closed, which reports read as the close date. Bind
 * {@link agentPrCloseParams} first, then the `WHERE` parameters.
 */
export const AGENT_PR_CLOSE_ASSIGNMENTS = `state = 'closed',
         updated_at = CASE WHEN state = 'closed' THEN updated_at ELSE ? END,
         close_reason = COALESCE(?, close_reason),
         merged_at = CASE WHEN ? = 'merged' THEN COALESCE(merged_at, ?) ELSE merged_at END,
         host_merged_at = COALESCE(?, host_merged_at),
         merged_into = COALESCE(?, merged_into),
         merged_into_default = COALESCE(?, merged_into_default),
         changed_lines = COALESCE(?, changed_lines)`;

/** SQL parameters for {@link AGENT_PR_CLOSE_ASSIGNMENTS}. */
export function agentPrCloseParams(
  reason: AgentPrCloseReason | undefined,
  merge: AgentPrMergeDetails,
): Array<number | string | null> {
  const now = Date.now();
  return [now, reason ?? null, reason ?? null, now, ...mergeDetailParams(merge)];
}

/** Parse one `agent_prs` row, filling legacy columns the schema no longer writes. */
function parseAgentPrRow(row: unknown): AgentPr {
  const record = parseRowObject(row, "agent_prs row");
  const repo = requireString(record, "repo", "agent_prs row");
  const prNumber = requireNumber(record, "pr_number", "agent_prs row");
  const provider =
    optionalEnum(CODE_HOST_PROVIDERS, record.provider, "provider", "agent_prs row") ?? "github";
  const instanceUrl =
    optionalString(record, "instance_url", "agent_prs row") ??
    (provider === "bitbucket" ? "https://bitbucket.org" : "https://github.com");
  return {
    provider,
    instanceUrl,
    projectId: optionalString(record, "project_id", "agent_prs row"),
    projectPath: optionalString(record, "project_path", "agent_prs row") ?? repo,
    changeNumber: optionalNumber(record, "change_number", "agent_prs row") ?? prNumber,
    webUrl:
      optionalString(record, "web_url", "agent_prs row") ??
      `https://github.com/${repo}/pull/${prNumber}`,
    repo,
    prNumber,
    branch: optionalString(record, "branch", "agent_prs row"),
    taskKey: optionalString(record, "task_key", "agent_prs row"),
    ticketUrl: optionalString(record, "ticket_url", "agent_prs row"),
    state: requireEnum(AGENT_PR_STATES, record.state, "state", "agent_prs row"),
    closeReason: optionalEnum(
      AGENT_PR_CLOSE_REASONS,
      record.close_reason,
      "close_reason",
      "agent_prs row",
    ),
    mergedAt:
      optionalNumber(record, "host_merged_at", "agent_prs row") ??
      optionalNumber(record, "merged_at", "agent_prs row"),
    createdAt: requireNumber(record, "created_at", "agent_prs row"),
    updatedAt: requireNumber(record, "updated_at", "agent_prs row"),
  };
}

/**
 * Map both legacy readonly schemas and the provider-aware schema.
 *
 * Deliberately per-row tolerant (mirrors `WebhookQueue.getAllRateLimits`): a
 * malformed `agent_prs` row is skipped and logged rather than throwing, so a
 * single corrupted row cannot stall the recurring loop that reads the watch
 * list. Fail-fast schema validation lives in `parseAgentPrRow`.
 */
export function parseAgentPrRows(rows: unknown[]): AgentPr[] {
  const result: AgentPr[] = [];
  for (const row of rows) {
    try {
      result.push(parseAgentPrRow(row));
    } catch (error) {
      console.warn(
        `⚠️  [WorkerState] skipping malformed agent_prs row: ${(error as Error).message}`,
      );
    }
  }
  return result;
}
