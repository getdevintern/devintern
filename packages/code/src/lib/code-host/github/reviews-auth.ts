/**
 * Which credential a {@link GitHubReviewsClient} authenticates with: its auth
 * mode, and the choice between a configured token, the stored OAuth
 * connection, and a customer-owned GitHub App.
 */

import type { GitHubAuth } from "@devintern/task-trackers";

import { GitHubAppAuth } from "./app-auth";
import { resolveGitHubAuthForApi } from "./auth";

export interface ReviewsClientConfig {
  token?: string;
  /**
   * Environment whose GitHub credential to use when `token` is not given
   * (default `process.env`). A stored OAuth connection is resolved before
   * every request.
   */
  env?: Record<string, string | undefined>;
  appAuth?: GitHubAppAuth;
  /** Repeats of a failed API request (default: those of `fetchWithRetry`). */
  maxRetries?: number;
  /**
   * Authentication policy for GitHub API calls.
   *
   * - `token-only`: hosted-relay workspaces. The central App receives events,
   *   while the local `GITHUB_TOKEN` fetches and mutates GitHub data.
   * - `app-first`: direct/self-hosted webhook installations, where the
   *   customer-owned App identity is needed for mention matching.
   * - `token-first`: interactive/default CLI behavior, preserving App auth as
   *   a backwards-compatible fallback when no token is configured.
   */
  authMode?: GitHubAuthMode;
  /**
   * Prefer GitHub App auth over a personal access token when both are
   * available. Used by the webhook server so the bot identity resolves
   * (`slug[bot]`), which is required for @mention matching and bot-attributed
   * commits. Default behavior (CLI) keeps the token taking precedence.
   */
  preferAppAuth?: boolean;
}

export type GitHubAuthMode = "token-only" | "token-first" | "app-first";

/** Internal subprocess override set by relay-backed workspace workers. */
export const GITHUB_AUTH_MODE_ENV = "DEVINTERN_GITHUB_AUTH_MODE";

/** Resolve the internal auth-mode override, falling back to the caller's mode. */
export function resolveGitHubAuthMode(fallback: GitHubAuthMode): GitHubAuthMode {
  const configured = process.env[GITHUB_AUTH_MODE_ENV];
  if (configured === "token-only" || configured === "token-first" || configured === "app-first") {
    return configured;
  }
  return fallback;
}

/** At most one of `token`, `oauth` and `appAuth` is used, in that order. */
export interface ReviewsCredential {
  token?: string;
  oauth?: Extract<GitHubAuth, { kind: "oauth" }>;
  appAuth?: GitHubAppAuth;
}

/** The configured token, else the stored OAuth connection. */
function userCredential(config: ReviewsClientConfig): ReviewsCredential {
  if (config.token) return { token: config.token };
  const auth = resolveGitHubAuthForApi(config.env ?? process.env);
  if (!auth) return {};
  return auth.kind === "token" ? { token: auth.token } : { oauth: auth };
}

/** Pick the credential for a client's configuration and auth mode. */
export function selectReviewsCredential(config: ReviewsClientConfig): ReviewsCredential {
  const authMode =
    config.authMode ?? resolveGitHubAuthMode(config.preferAppAuth ? "app-first" : "token-first");

  if (authMode === "token-only") return userCredential(config);

  if (authMode === "app-first") {
    // App-first: use GitHub App auth when available, falling back to a token
    // only if no App credentials are configured. The two are kept mutually
    // exclusive so getToken() routes through the App.
    const appAuth = config.appAuth ?? GitHubAppAuth.fromEnvironment() ?? undefined;
    return appAuth ? { appAuth } : userCredential(config);
  }

  // Default (token-first) behavior. An App passed in beats a stored connection.
  const user = userCredential(config);
  if (config.appAuth) return { token: user.token, appAuth: config.appAuth };
  if (user.token || user.oauth) return user;
  // Try to initialize app auth from environment if no token provided
  return { appAuth: GitHubAppAuth.fromEnvironment() ?? undefined };
}
