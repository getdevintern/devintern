/**
 * "Ask DevIntern for changes" on one of its own PRs: the `propose_pr_feedback`
 * proposal and its apply step.
 *
 * Applying posts the comment on the PR through the code-host layer as the
 * person (the repo's `GITHUB_TOKEN`, never the bot identity, whose comments
 * the worker ignores), with a mention of the bot login the worker answers
 * to, so the comment starts the usual change-request pass. Only open agent PRs of a registered GitHub repo are accepted, both
 * when the agent proposes and again when a person applies.
 */

import { existsSync } from "fs";

import {
  botMentionAliases,
  botMentionCandidates,
  mentionsAnyBot,
} from "../acquirers/mention-sweep";
import { RELAY_BOT_LOGIN } from "../relay/state";
import { isBotAuthored } from "../review/mention-trigger";
import type { PrFeedbackProposalPayload, Proposal } from "../state/proposals";
import { WorkerState } from "../state/worker-state";
import type { AgentPr } from "../state/worker-state";
import { loadWorkerWorkspaceConfig } from "../workspace/config";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { repoGitHubSlug } from "../workspace/env";
import { workspaceConfigPath, workspaceDbPath } from "../workspace/paths";
import type { ApplyStepResult } from "./apply-config";
import type { ProposalContext, ProposeOutcome } from "./propose";

/** Longest comment body accepted (GitHub's own limit is 65 536). */
export const MAX_PR_FEEDBACK_CHARS = 60_000;

/**
 * The registered repo `nameOrSlug` names: a `[[repos]] name`, or the GitHub
 * `owner/name` of one (as the agent PR list shows it).
 */
export function findRegisteredRepo(
  config: Pick<WorkspaceConfig, "repos">,
  nameOrSlug: string,
): RepoConfig | undefined {
  const wanted = nameOrSlug.trim().toLowerCase();
  if (!wanted) return undefined;
  return (
    config.repos.find((repo) => repo.name.toLowerCase() === wanted) ??
    config.repos.find((repo) => repoGitHubSlug(repo)?.toLowerCase() === wanted)
  );
}

/** The open agent PR `slug#prNumber`, or null (also when the DB does not exist yet). */
export function findOpenAgentPr(
  workspaceDir: string,
  slug: string,
  prNumber: number,
): AgentPr | null {
  const dbPath = workspaceDbPath(workspaceDir);
  if (!existsSync(dbPath)) return null;
  let state: WorkerState | null = null;
  try {
    state = new WorkerState(dbPath, { readonly: true });
    const wanted = slug.toLowerCase();
    return (
      state
        .listOpenAgentPrs()
        .find((pr) => pr.repo.toLowerCase() === wanted && pr.prNumber === prNumber) ?? null
    );
  } catch {
    return null;
  } finally {
    state?.close();
  }
}

/** A registered repo with its GitHub project and the open agent PR, or why not. */
type AgentPrTarget =
  | { ok: true; repo: RepoConfig; slug: string; pr: AgentPr }
  | { ok: false; error: string };

/** Resolve `repo#prNumber` to an open agent PR of a registered GitHub repo. */
export function resolveAgentPrTarget(
  workspaceDir: string,
  repoName: string,
  prNumber: number,
): AgentPrTarget {
  let config: WorkspaceConfig;
  try {
    config = loadWorkerWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const repo = findRegisteredRepo(config, repoName);
  if (!repo) {
    const names = config.repos.map((entry) => entry.name);
    return {
      ok: false,
      error:
        `Unknown repo "${repoName}": only PRs of registered repos can get feedback. ` +
        `Registered repos: ${names.length > 0 ? names.join(", ") : "(none)"}.`,
    };
  }
  const slug = repoGitHubSlug(repo);
  if (!slug) {
    return {
      ok: false,
      error: `Repo "${repo.name}" is not on GitHub; asking for PR changes from the dashboard supports GitHub repos only.`,
    };
  }
  const pr = findOpenAgentPr(workspaceDir, slug, prNumber);
  if (!pr) {
    return {
      ok: false,
      error:
        `${slug}#${prNumber} is not an open DevIntern PR, so DevIntern will not act on it. ` +
        "Only open PRs the agent opened (list_agent_prs) can be sent feedback; for other PRs, " +
        "comment on the PR directly.",
    };
  }
  return { ok: true, repo, slug, pr };
}

/** `propose_pr_feedback`: check the PR is an open agent PR, then store a pending proposal. */
export function proposePrFeedback(
  ctx: ProposalContext,
  input: { repo: string; prNumber: number; body: string; rationale?: string },
): ProposeOutcome<{ proposal: Proposal }> {
  const body = input.body.trim();
  const errors: string[] = [];
  if (!body) errors.push("body must not be empty.");
  if (body.length > MAX_PR_FEEDBACK_CHARS) {
    errors.push(`body is too large (${body.length} chars; maximum ${MAX_PR_FEEDBACK_CHARS}).`);
  }
  if (errors.length > 0) return { ok: false, errors };
  const target = resolveAgentPrTarget(ctx.workspaceDir, input.repo, input.prNumber);
  if (!target.ok) return { ok: false, errors: [target.error] };
  const proposal = ctx.store.create({
    kind: "pr_feedback",
    rationale: input.rationale,
    payload: {
      repo: target.repo.name,
      slug: target.slug,
      prNumber: input.prNumber,
      prUrl: target.pr.webUrl,
      body,
    },
  });
  return { ok: true, proposal };
}

/** Who asked, for the comment footer: the dashboard caller without its `dashboard:` prefix. */
export function feedbackCallerLabel(actor: string | undefined): string {
  if (!actor || actor === "cli") return "the worker owner (CLI)";
  if (actor === "dashboard:local") return "the worker owner (local dashboard)";
  return actor.replace(/^dashboard:/, "");
}

/**
 * Hidden marker naming the proposal a posted comment came from, so a retried
 * apply finds the comment instead of posting it twice. It must not start
 * with `<!-- devintern`: that marks worker-authored comments, which the
 * mention gate skips.
 */
export function prFeedbackMarker(proposalId: string): string {
  return `<!-- dashboard-request:${proposalId} -->`;
}

/**
 * The posted comment: the bot mention first (so it triggers the change
 * request pass), the text, then a footer naming who asked and the hidden
 * proposal marker.
 */
export function prFeedbackComment(
  mention: string,
  body: string,
  actor?: string,
  proposalId?: string,
): string {
  const login = mention.replace(/^@/, "").replace(/\[bot\]$/i, "");
  return [
    `@${login} ${body.trim()}`,
    "",
    "---",
    `<sub>Requested from the DevIntern dashboard by ${feedbackCallerLabel(actor)}.</sub>`,
    ...(proposalId ? [prFeedbackMarker(proposalId)] : []),
  ].join("\n");
}

/** A GitHub client posting PR comments as a person (never as the bot). */
interface PrCommentClient {
  createPullRequestComment(
    owner: string,
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<string | undefined>;
  findIssueCommentUrl(
    owner: string,
    repo: string,
    prNumber: number,
    needle: string,
  ): Promise<string | null>;
}

/** GitHub account a comment is posted as. */
export interface CommentAuthor {
  login: string;
  /** `User` or `Bot`, as GitHub reports it. */
  type: string;
}

/** How a repo's PR comments are posted, and the login that triggers review addressing. */
export interface PrCommentChannel {
  client: PrCommentClient;
  /** The bot login a mention must name (relay App login, or the custom App / bot identity). */
  mentionLogin: () => Promise<string | null>;
  /** Who `client` posts as; null when no personal token is configured (App credentials only). */
  author: () => Promise<CommentAuthor | null>;
}

/**
 * The bot login the worker answers to for `slug`: the hosted relay App
 * (`RELAY_BOT_LOGIN`) when events arrive through the relay, else the
 * identity the fleet client authenticates as (a custom App or a Bot-type
 * token), else the first `GITHUB_BOT_ALIASES` entry.
 *
 * Comments are posted with a separate token-only client on the repo's
 * `GITHUB_TOKEN`: a comment written as the bot (the custom App, a Bot-type
 * token or an alias machine user) is skipped by every mention trigger, so it
 * would never start the change-request pass.
 */
async function fleetPrCommentChannel(
  workspaceDir: string,
  slug: string,
): Promise<PrCommentChannel> {
  const [
    { createFleetGitHubClientResolver, fleetGitHubTokenForRepo, resolveFleetGitHubHosting },
    { GitHubReviewsClient },
  ] = await Promise.all([
    import("../workspace/fleet-event-acquirers"),
    import("../code-host/github/reviews"),
  ]);
  const config = loadWorkerWorkspaceConfig(workspaceConfigPath(workspaceDir));
  const { usesHostedApp } = await resolveFleetGitHubHosting(workspaceDir);
  const identity = createFleetGitHubClientResolver(
    config,
    workspaceDir,
    usesHostedApp,
    GitHubReviewsClient,
  )(slug);
  const token = fleetGitHubTokenForRepo(config, workspaceDir, slug) || process.env.GITHUB_TOKEN;
  const poster = new GitHubReviewsClient({ authMode: "token-only", token });
  const [owner, name] = slug.split("/") as [string, string];
  return {
    client: {
      createPullRequestComment: (...args) => poster.createPullRequestComment(...args),
      findIssueCommentUrl: (o, r, prNumber, needle) =>
        findIssueCommentUrl(poster, { owner: o, repo: r, prNumber }, needle),
    },
    mentionLogin: async () => {
      if (usesHostedApp) return RELAY_BOT_LOGIN;
      const resolved = await identity.getBotUsername(owner, name).catch(() => null);
      return resolved ?? botMentionAliases()[0] ?? null;
    },
    author: async () => {
      if (!token) return null;
      // A token-only client: the login is the token's account, and
      // getBotUsername names it only when GitHub reports a Bot-type account.
      const login = await poster.getCommentAuthorLogin(owner, name);
      const bot = await poster.getBotUsername(owner, name);
      return { login, type: bot ? "Bot" : "User" };
    },
  };
}

/** The pages of PR conversation comments scanned for a proposal's marker. */
const MARKER_SCAN_PAGES = 10;

/**
 * Web URL of the newest conversation comment on a PR whose body contains
 * `needle`, or null.
 */
async function findIssueCommentUrl(
  client: Pick<import("../code-host/github/reviews").GitHubReviewsClient, "conditionalGet">,
  pr: { owner: string; repo: string; prNumber: number },
  needle: string,
): Promise<string | null> {
  let found: string | null = null;
  for (let page = 1; page <= MARKER_SCAN_PAGES; page++) {
    const path = `/repos/${pr.owner}/${pr.repo}/issues/${pr.prNumber}/comments?per_page=100&page=${page}`;
    const { data } = await client.conditionalGet<
      Array<{ body?: string | null; html_url?: string }>
    >(path, pr.owner, pr.repo);
    const comments = data ?? [];
    for (const comment of comments) {
      if (!comment.body?.includes(needle)) continue;
      found = comment.html_url ?? `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.prNumber}`;
    }
    if (comments.length < 100) break;
  }
  return found;
}

/** Collaborators of {@link postPrFeedback}; tests pass a fake channel. */
export interface PostPrFeedbackDeps {
  channel?: (workspaceDir: string, slug: string) => Promise<PrCommentChannel>;
}

/** Who applies and which proposal. */
export interface PostPrFeedbackRequest {
  proposalId: string;
  actor?: string;
}

/**
 * Why DevIntern would ignore `comment` posted by `author`, or null when the
 * mention gate would accept it (the same checks the webhook, the relay and
 * the review poller run).
 */
export function prFeedbackRejection(
  comment: string,
  author: CommentAuthor,
  mentionLogin: string,
): string | null {
  const botNames = botMentionCandidates(mentionLogin);
  if (isBotAuthored({ user: author, body: comment }, botNames)) {
    return (
      `The GitHub token for this repo authenticates as ${author.login}, which DevIntern treats ` +
      "as its own bot account and ignores, so the comment would not start a change request. " +
      "Set GITHUB_TOKEN to a personal token, or comment on the PR yourself."
    );
  }
  if (!mentionsAnyBot(comment, botNames)) {
    return `The comment does not mention @${mentionLogin}, so DevIntern would not act on it.`;
  }
  return null;
}

function postedResult(
  slug: string,
  repo: string,
  payload: PrFeedbackProposalPayload,
  url: string,
  alreadyPosted: boolean,
): ApplyStepResult {
  const where = `${slug}#${payload.prNumber}`;
  return {
    ok: true,
    result: {
      summary: alreadyPosted
        ? `The change request on ${where} was already posted; nothing new was posted.`
        : `Posted the change request on ${where}.`,
      detail: { url, repo, prNumber: payload.prNumber, body: payload.body },
    },
  };
}

/**
 * Apply step of a `pr_feedback` proposal: re-check the PR, check the comment
 * would reach the worker, post it with the mention, caller footer and
 * proposal marker (once: a retried apply reuses a comment already posted),
 * and report its URL.
 */
export async function postPrFeedback(
  workspaceDir: string,
  payload: PrFeedbackProposalPayload,
  request: PostPrFeedbackRequest,
  deps: PostPrFeedbackDeps = {},
): Promise<ApplyStepResult> {
  const target = resolveAgentPrTarget(workspaceDir, payload.repo, payload.prNumber);
  if (!target.ok) return { ok: false, error: target.error };
  const channel = await (deps.channel ?? fleetPrCommentChannel)(workspaceDir, target.slug);
  const login = await channel.mentionLogin();
  if (!login) {
    return {
      ok: false,
      error:
        "No DevIntern bot login is known for this workspace, so a comment would not reach the " +
        "worker. Connect the relay (`devintern worker connect`) or set GITHUB_BOT_ALIASES.",
    };
  }
  const author = await channel.author();
  if (!author) {
    return {
      ok: false,
      error:
        "Asking for PR changes posts the comment as you, with the repo's GITHUB_TOKEN, but none is " +
        "set (only GitHub App credentials are). DevIntern ignores comments from its own App, so " +
        "set GITHUB_TOKEN to a personal token, or comment on the PR yourself.",
    };
  }
  const comment = prFeedbackComment(login, payload.body, request.actor, request.proposalId);
  const rejection = prFeedbackRejection(comment, author, login);
  if (rejection) return { ok: false, error: rejection };
  const [owner, name] = target.slug.split("/") as [string, string];
  // Every apply looks for the proposal's marker first, not only a stale
  // `applying` retry: a POST GitHub accepted but whose response was lost
  // (timeout, 5xx) releases the proposal to pending, and the next click must
  // not post the comment, and start a change request, a second time.
  const existing = await channel.client.findIssueCommentUrl(
    owner,
    name,
    payload.prNumber,
    prFeedbackMarker(request.proposalId),
  );
  if (existing) return postedResult(target.slug, target.repo.name, payload, existing, true);
  const url =
    (await channel.client.createPullRequestComment(owner, name, payload.prNumber, comment)) ??
    target.pr.webUrl;
  return postedResult(target.slug, target.repo.name, payload, url, false);
}
