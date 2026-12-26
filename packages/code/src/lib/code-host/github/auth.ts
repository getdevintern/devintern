/**
 * The one GitHub token resolver for the CLI: an explicit `GITHUB_TOKEN`, else
 * the stored OAuth connection refreshed through the relay, else nothing
 * (callers may still fall back to a customer-owned GitHub App).
 *
 * Resolve right before use: user tokens expire after 8 hours.
 */

import { injectedGitHubTokenEnv, resolveGitHubAuth } from "@devintern/task-trackers";
import type { GitHubAuth, GitHubClientToken } from "@devintern/task-trackers";

import { createRelayGitHubRefresh } from "../../relay/github-oauth-token";
import type { RelayGitHubRefreshOptions } from "../../relay/github-oauth-token";
import { hasGitHubAppCredentials } from "./app-setup";

type Env = Record<string, string | undefined>;

/** Validity a long-running subprocess (an agent, `gh`) needs when it starts. */
const SUBPROCESS_MIN_VALIDITY_MS = 60 * 60 * 1000;

/** Resolve the GitHub credential for API use, refreshing through the relay. */
export function resolveGitHubAuthForApi(
  env: Env = process.env,
  options: RelayGitHubRefreshOptions = {},
): GitHubAuth | null {
  return resolveGitHubAuth(env, { refreshTokens: createRelayGitHubRefresh(options) });
}

/** Whether a token or a stored connection is configured. Never refreshes. */
export function hasGitHubCredential(env: Env = process.env): boolean {
  return resolveGitHubAuth(env) !== null;
}

/**
 * Whether this environment resolves a GitHub pull-request credential: an
 * explicit `GITHUB_TOKEN`, a stored GitHub OAuth connection, or a custom
 * GitHub App (`GITHUB_APP_ID` plus its private key). Never refreshes or
 * prints a token.
 */
export function hasGitHubPrCredential(env: Env = process.env): boolean {
  return hasGitHubCredential(env) || hasGitHubAppCredentials(env);
}

/** What an API client takes: the fixed token, or a getter for a stored connection. */
export function githubClientToken(auth: GitHubAuth): GitHubClientToken {
  if (auth.kind === "token") return auth.token;
  return Object.assign(() => auth.getToken(), { reportRejected: auth.reportRejected });
}

let lastWarning: string | undefined;

function warnOnce(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (message === lastWarning) return;
  lastWarning = message;
  console.warn(`⚠️  Could not get a GitHub token: ${message}`);
}

/**
 * Refresh a stored connection when less than `minValidityMs` is left (default
 * 15 minutes), so a synchronous git call that follows reads a fresh token.
 * A no-op with an explicit `GITHUB_TOKEN`. Never throws.
 */
export async function refreshGitHubToken(
  env: Env = process.env,
  options: { minValidityMs?: number } = {},
): Promise<void> {
  const auth = resolveGitHubAuthForApi(env);
  if (auth?.kind !== "oauth") return;
  await auth.getToken(options).catch(warnOnce);
}

/**
 * `env` with a fresh `GITHUB_TOKEN` from the stored connection, for a
 * subprocess that reads the variable (`gh`, an agent) or a probe that takes an
 * env. Returned unchanged with an explicit token, without a connection, or
 * when no token can be obtained. The token stays in memory.
 *
 * @param options.minValidityMs - Required remaining lifetime (default 15 minutes)
 * @param options.quiet - Do not warn when no token can be obtained
 */
export async function githubTokenEnv<T extends Env>(
  env: T,
  { quiet, ...options }: { minValidityMs?: number; quiet?: boolean } = {},
): Promise<T> {
  const auth = resolveGitHubAuthForApi(env);
  if (auth?.kind !== "oauth") return env;
  try {
    return { ...env, ...injectedGitHubTokenEnv(await auth.getToken(options)) };
  } catch (error) {
    if (!quiet) warnOnce(error);
    return env;
  }
}

/**
 * Spawn options for an agent, with a GitHub token that stays valid for at
 * least an hour. The options are returned unchanged when there is nothing to add.
 *
 * @param source - Environment that decides the credential; also the base when
 *   the spawn would inherit `process.env`
 */
export async function withAgentGitHubToken<T extends { spawnOptions?: { env?: Env } }>(
  options: T,
  source: Env = process.env,
): Promise<T> {
  const auth = resolveGitHubAuthForApi(source);
  if (auth?.kind !== "oauth") return options;
  try {
    const token = await auth.getToken({ minValidityMs: SUBPROCESS_MIN_VALIDITY_MS });
    const env = options.spawnOptions?.env ?? process.env;
    return {
      ...options,
      spawnOptions: {
        ...options.spawnOptions,
        env: { ...env, ...injectedGitHubTokenEnv(token) },
      },
    };
  } catch (error) {
    warnOnce(error);
    return options;
  }
}
