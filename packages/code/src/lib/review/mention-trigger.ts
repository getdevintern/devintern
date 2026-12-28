/**
 * The PR comment or review that @mentioned the bot and triggered a feedback
 * run. The worker hands it to the `address-review` subprocess
 * (`--mention <kind>:<id>`) so the mention itself is addressed as feedback,
 * also on PRs that have no reviews at all.
 *
 * Only the kind and id cross the process boundary: the subprocess re-fetches
 * the body with its own credentials, so comment text never lands in argv.
 */

/** Where the mention was written. */
export type MentionKind = "issue_comment" | "review_comment" | "review";

export const MENTION_KINDS: readonly MentionKind[] = ["issue_comment", "review_comment", "review"];

/** A GitHub comment or review that @mentioned the bot. */
export interface CommentMentionTrigger {
  kind: MentionKind;
  /** Issue comment, review comment, or review id (per `kind`). */
  id: number;
}

/**
 * Feedback typed in the dashboard (an applied `propose_pr_feedback`
 * proposal). It has no GitHub comment: the text travels with the trigger.
 */
export interface DashboardFeedbackTrigger {
  kind: "dashboard";
  /** The proposal the feedback came from; also its idempotency key. */
  proposalId: string;
  /** The feedback text. */
  body: string;
  /** Dashboard caller who applied it (`dashboard:<login>`). */
  actor?: string;
  /** Page chat the proposal was made in, when known. */
  chatId?: string;
}

export type MentionTrigger = CommentMentionTrigger | DashboardFeedbackTrigger;

/**
 * New feedback on a PR the worker created, seen by review polling or the relay.
 * Nobody has to be mentioned there: every new inline comment is in scope.
 */
export interface AgentPrTrigger {
  kind: "agent_pr";
}

export const AGENT_PR_TRIGGER: AgentPrTrigger = { kind: "agent_pr" };

/** Why the worker starts a feedback run on a PR. */
export type FeedbackTrigger = MentionTrigger | AgentPrTrigger;

/** Env var carrying a {@link DashboardFeedbackTrigger} as JSON into the subprocess (never argv). */
export const DASHBOARD_FEEDBACK_ENV = "DEVINTERN_DASHBOARD_FEEDBACK";

/** `--mention` argument value for a trigger (`<kind>:<id>`, `dashboard:<proposalId>`). */
export function formatMentionArg(trigger: MentionTrigger): string {
  return trigger.kind === "dashboard"
    ? `dashboard:${trigger.proposalId}`
    : `${trigger.kind}:${trigger.id}`;
}

/** Parse a GitHub `--mention` argument value; `undefined` when malformed. */
export function parseMentionArg(value: string): CommentMentionTrigger | undefined {
  const match = /^(issue_comment|review_comment|review):(\d+)$/.exec(value.trim());
  if (!match) return undefined;
  const id = Number(match[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  return { kind: match[1] as MentionKind, id };
}

/**
 * Read the dashboard trigger a `--mention dashboard:<proposalId>` run belongs
 * to from its env JSON; `undefined` when absent, malformed or for another proposal.
 */
export function readDashboardFeedback(
  value: string,
  env: Record<string, string | undefined> = process.env,
): DashboardFeedbackTrigger | undefined {
  const proposalId = /^dashboard:(.+)$/.exec(value.trim())?.[1];
  const raw = env[DASHBOARD_FEEDBACK_ENV];
  if (!proposalId || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<DashboardFeedbackTrigger>;
    if (parsed.proposalId !== proposalId || typeof parsed.body !== "string") return undefined;
    return {
      kind: "dashboard",
      proposalId,
      body: parsed.body,
      ...(typeof parsed.actor === "string" ? { actor: parsed.actor } : {}),
      ...(typeof parsed.chatId === "string" ? { chatId: parsed.chatId } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Stable key for deduping triggers (`<kind>:<id>`). */
export function mentionTriggerKey(trigger: MentionTrigger): string {
  return formatMentionArg(trigger);
}

/**
 * Marker that every comment the worker itself posts carries
 * (`<!-- devintern:… -->`). In relay mode the worker writes with the user's
 * own token, so the author login alone cannot tell a worker comment apart.
 */
const WORKER_COMMENT_MARKER = "<!-- devintern";

/** Whether `body` is a comment the worker posted, whichever account it used. */
export function isWorkerComment(body: string | null | undefined): boolean {
  return body?.includes(WORKER_COMMENT_MARKER) ?? false;
}

/**
 * Whether a comment or review was written by the bot or the worker itself.
 * Acting on one would let the agent trigger itself in a loop.
 *
 * @param item - Author and body of the comment or review
 * @param botNames - Bot logins the mention gate matches (with or without `[bot]`)
 */
export function isBotAuthored(
  item: { user?: { login?: string; type?: string } | null; body?: string | null },
  botNames: readonly string[] = [],
): boolean {
  const login = item.user?.login?.toLowerCase();
  if (item.user?.type === "Bot" || login?.endsWith("[bot]")) return true;
  if (login) {
    const bare = login.replace(/\[bot\]$/, "");
    if (botNames.some((name) => name.toLowerCase().replace(/\[bot\]$/, "") === bare)) return true;
  }
  return isWorkerComment(item.body);
}
