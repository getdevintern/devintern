/** The wizards' offer to use a signed-in GitHub CLI token instead of pasting one. */

import {
  PROBE_TIMEOUT_MS,
  condenseMessage,
  describeGitHubTokenProblem,
  withTimeout,
} from "@devintern/task-trackers";
import type { LogFn, ProbeFn, PromptFn } from "@devintern/task-trackers";

import { describeGitHubCliToken } from "./github-cli-token";
import type { GitHubCliToken } from "./github-cli-token";

/** Outcome of offering a signed-in `gh` token: absent, declined, rejected, or accepted. */
type GitHubCliTokenOffer =
  | { status: "accepted"; token: string; session: GitHubCliToken }
  | { status: "declined" }
  | { status: "rejected"; reason: string }
  | { status: "unavailable" };

/**
 * Offer a signed-in GitHub CLI token in place of pasting one.
 *
 * The token is probed with the same tracker probe as a pasted token (repo
 * access when a repository is known) before the offer, so a token the API
 * rejects is never written to any env file. The result separates a declined
 * offer from a rejected token so callers can fall back to the normal prompt
 * only when the user did not want the token.
 */
export async function offerGitHubCliToken(options: {
  token: GitHubCliToken | null;
  prompt: PromptFn;
  log: LogFn;
  probe: ProbeFn;
  repoSlug?: string;
}): Promise<GitHubCliTokenOffer> {
  const { token, prompt, log, probe, repoSlug } = options;
  if (!token) return { status: "unavailable" };
  const env: Record<string, string> = { GITHUB_TOKEN: token.token };
  if (repoSlug) env.GITHUB_REPO = repoSlug;
  try {
    await withTimeout(probe("github", env), PROBE_TIMEOUT_MS);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const problem = describeGitHubTokenProblem(message, repoSlug);
    const reason = problem?.text ?? condenseMessage(message);
    log(`⚠️  Not using the GitHub CLI token: ${reason}`);
    return { status: "rejected", reason };
  }
  const answer = (
    await prompt(`Use your GitHub CLI token (${describeGitHubCliToken(token)})? [Y/n]: `)
  )
    .trim()
    .toLowerCase();
  if (answer === "n" || answer === "no") return { status: "declined" };
  return { status: "accepted", token: token.token, session: token };
}

/**
 * Offer a signed-in `gh` token in place of the `GITHUB_TOKEN` prompt.
 *
 * @returns true when the token was accepted and written into `values`
 */
export async function reuseGitHubCliToken(options: {
  values: Record<string, string>;
  stepDefaults?: Record<string, string>;
  readGh: () => GitHubCliToken | null;
  prompt: PromptFn;
  log: LogFn;
  probe: ProbeFn;
}): Promise<boolean> {
  if (options.values.GITHUB_TOKEN || process.env.GITHUB_TOKEN) return false;
  const token = options.readGh();
  const offer = await offerGitHubCliToken({
    token,
    prompt: options.prompt,
    log: options.log,
    probe: options.probe,
    repoSlug:
      options.values.GITHUB_REPO || options.stepDefaults?.GITHUB_REPO || process.env.GITHUB_REPO,
  });
  if (offer.status !== "accepted") return false;
  options.values.GITHUB_TOKEN = offer.token;
  options.log(`🔑 Using your GitHub CLI token (${describeGitHubCliToken(offer.session)}).`);
  return true;
}
