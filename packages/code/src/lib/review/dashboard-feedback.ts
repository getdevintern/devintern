/**
 * Feedback a person typed in the dashboard (an applied PR feedback
 * proposal): who asked, and the reply the worker leaves on the PR once the
 * run is done. The reply carries a worker marker, so no mention gate treats
 * it as a request itself.
 *
 * A reply written in a Linear agent session travels the same way, with a
 * `linear:<name>` actor. Its text is not quoted on the PR, so ticket
 * discussion never leaks into the repository.
 */

import type { ProcessedConversationComment } from "../../types/github-webhooks";
import type { DashboardFeedbackTrigger } from "./mention-trigger";

/** Longest quote of the request in the PR reply; the run record keeps the full text. */
export const MAX_REPLY_QUOTE_CHARS = 500;

/** Actor prefix of a request that came from a Linear agent session. */
export const LINEAR_ACTOR_PREFIX = "linear:";

/** Where a request was typed, for PR replies and run records. */
export function feedbackOriginLabel(actor: string | undefined): string {
  return actor?.startsWith(LINEAR_ACTOR_PREFIX)
    ? "a Linear agent session"
    : "the DevIntern dashboard";
}

/** Who asked, for the PR reply: the dashboard caller without its `dashboard:` prefix. */
export function feedbackCallerLabel(actor: string | undefined): string {
  if (actor?.startsWith(LINEAR_ACTOR_PREFIX)) {
    return `${actor.slice(LINEAR_ACTOR_PREFIX.length)} (Linear)`;
  }
  if (!actor || actor === "cli") return "the worker owner (CLI)";
  if (actor === "dashboard:local") return "the worker owner (local dashboard)";
  return actor.replace(/^dashboard:/, "");
}

/** The request as a blockquote: mentions neutralized, long text truncated. */
export function quoteRequest(body: string): string {
  const text = body.trim().replace(/@/g, "@​");
  const clipped =
    text.length > MAX_REPLY_QUOTE_CHARS
      ? `${text.slice(0, MAX_REPLY_QUOTE_CHARS).trimEnd()}…`
      : text;
  return clipped
    .split(/\r?\n/)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}

/** What the run did with the request. */
export type DashboardFeedbackOutcome = "addressed" | "no_changes";

/** Hidden marker on the reply (worker-authored, and names the proposal). */
export function dashboardReplyMarker(proposalId: string): string {
  return `<!-- devintern:dashboard-feedback:${proposalId} -->`;
}

/**
 * The PR comment that closes the loop on a dashboard request.
 *
 * @param answer - The agent's cleaned answer, when it changed nothing for the request
 */
export function dashboardFeedbackReply(
  request: DashboardFeedbackTrigger,
  outcome: DashboardFeedbackOutcome,
  answer?: string,
): string {
  const caller = `\`${feedbackCallerLabel(request.actor).replace(/`/g, "'")}\``;
  const origin = feedbackOriginLabel(request.actor);
  const head =
    outcome === "addressed"
      ? `Addressed feedback requested from ${origin} by ${caller}`
      : `The agent made no changes for feedback requested from ${origin} by ${caller}`;
  const marker = dashboardReplyMarker(request.proposalId);
  const closing = [...(answer ? [answer, ""] : []), marker];
  if (request.actor?.startsWith(LINEAR_ACTOR_PREFIX))
    return [`${head}.`, "", ...closing].join("\n");
  return [`${head}:`, "", quoteRequest(request.body), "", ...closing].join("\n");
}

/** Stands in for the comment id of a dashboard request, which has none on the host. */
export const DASHBOARD_COMMENT_ID = 0;

/** The request as the conversation comment the agent reads. */
export function dashboardConversationComment(
  request: DashboardFeedbackTrigger,
): ProcessedConversationComment {
  return {
    id: DASHBOARD_COMMENT_ID,
    body: request.body,
    author: feedbackCallerLabel(request.actor),
    createdAt: new Date().toISOString(),
  };
}

/** One request to run feedback typed in the dashboard through the worker. */
export interface DashboardFeedbackDispatchRequest {
  /** `owner/repo` of the PR. */
  slug: string;
  prNumber: number;
  trigger: DashboardFeedbackTrigger;
}

/** What the worker answered: the run is queued, not finished. */
export interface DashboardFeedbackDispatchResult {
  /** Plain-language state for the card, e.g. that a usage limit holds the run back. */
  message: string;
  /** The run, when it already exists (the run row is created once the job starts). */
  runId?: number;
}

/** Hands a dashboard request to the worker's PR feedback pipeline. */
export type DashboardFeedbackDispatcher = (
  request: DashboardFeedbackDispatchRequest,
) => Promise<DashboardFeedbackDispatchResult>;
