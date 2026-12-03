/**
 * "Ask DevIntern for changes" on one of its own PRs: the `propose_pr_feedback`
 * proposal and its apply step.
 *
 * Applying posts the comment on the PR through the code-host layer, the same
 * GitHub client the worker's fleet handlers use, with a mention of the bot
 * login the worker answers to, so the comment starts the usual change-request
 * pass. Only open agent PRs of a registered GitHub repo are accepted, both
 * when the agent proposes and again when a person applies.
 */

import { existsSync } from "fs";

import { RELAY_BOT_LOGIN } from "../relay/state";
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
 * The posted comment: the bot mention first (so it triggers the change
 * request pass), the text, then a footer naming who asked. No
 * `<!-- devintern` marker: that would mark it bot-authored and be skipped.
 */
export function prFeedbackComment(mention: string, body: string, actor?: string): string {
  const login = mention.replace(/^@/, "").replace(/\[bot\]$/i, "");
  return [
    `@${login} ${body.trim()}`,
    "",
    "---",
    `<sub>Requested from the DevIntern dashboard by ${feedbackCallerLabel(actor)}.</sub>`,
  ].join("\n");
}

/** A GitHub client able to post a PR comment and name the bot it authenticates as. */
interface PrCommentClient {
  getBotUsername(owner: string, repo: string): Promise<string | null>;
  createPullRequestComment(
    owner: string,
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<string | undefined>;
}

/** How a repo's PR comments are posted, and the login that triggers review addressing. */
export interface PrCommentChannel {
  client: PrCommentClient;
  /** The bot login a mention must name (relay App login, or the custom App / bot identity). */
  mentionLogin: () => Promise<string | null>;
}

/**
 * The fleet's GitHub client for `slug` and its bot login: the hosted relay
 * App (`RELAY_BOT_LOGIN`) when events arrive through the relay, else the
 * identity the client authenticates as (a custom App or a Bot-type token),
 * else the first `GITHUB_BOT_ALIASES` entry.
 */
async function fleetPrCommentChannel(
  workspaceDir: string,
  slug: string,
): Promise<PrCommentChannel> {
  const [{ createFleetGitHubClientResolver, resolveFleetGitHubHosting }, { GitHubReviewsClient }] =
    await Promise.all([
      import("../workspace/fleet-event-acquirers"),
      import("../code-host/github/reviews"),
    ]);
  const config = loadWorkerWorkspaceConfig(workspaceConfigPath(workspaceDir));
  const { usesHostedApp } = await resolveFleetGitHubHosting(workspaceDir);
  const client = createFleetGitHubClientResolver(
    config,
    workspaceDir,
    usesHostedApp,
    GitHubReviewsClient,
  )(slug);
  const [owner, name] = slug.split("/") as [string, string];
  return {
    client,
    mentionLogin: async () => {
      if (usesHostedApp) return RELAY_BOT_LOGIN;
      const identity = await client.getBotUsername(owner, name).catch(() => null);
      if (identity) return identity;
      const alias = (process.env.GITHUB_BOT_ALIASES ?? "")
        .split(",")
        .map((entry) => entry.trim())
        .find(Boolean);
      return alias ?? null;
    },
  };
}

/** Collaborators of {@link postPrFeedback}; tests pass a fake channel. */
export interface PostPrFeedbackDeps {
  channel?: (workspaceDir: string, slug: string) => Promise<PrCommentChannel>;
}

/**
 * Apply step of a `pr_feedback` proposal: re-check the PR, post the comment
 * with the mention and caller footer, and report its URL.
 */
export async function postPrFeedback(
  workspaceDir: string,
  payload: PrFeedbackProposalPayload,
  actor: string | undefined,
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
  const [owner, name] = target.slug.split("/") as [string, string];
  const comment = prFeedbackComment(login, payload.body, actor);
  const url =
    (await channel.client.createPullRequestComment(owner, name, payload.prNumber, comment)) ??
    target.pr.webUrl;
  return {
    ok: true,
    result: {
      summary: `Posted the change request on ${target.slug}#${payload.prNumber}.`,
      detail: { url, repo: target.repo.name, prNumber: payload.prNumber },
    },
  };
}
