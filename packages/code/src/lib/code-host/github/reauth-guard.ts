/**
 * Stops work on a GitHub repository while its selected credential is a stored
 * OAuth connection that needs re-authorization. Without this a run would go on
 * with no token: the agent runs, git commits as a placeholder author, and a
 * push uses whatever ambient credential the host has (a helper, `gh`, another
 * account).
 *
 * An explicit `GITHUB_TOKEN` and a configured GitHub App are unaffected.
 */

import { GitHubReauthRequiredError, resolveGitHubAuth } from "@devintern/task-trackers";

import { tagOutcomeClass } from "../../state/run-outcome";
import { parseGitRemoteUrl } from "../provider";
import { refreshGitHubToken } from "./auth";

type Env = Record<string, string | undefined>;

/** Whether `remote` is a repository on github.com, over any protocol. */
export function isGitHubRemote(remote: string): boolean {
  return parseGitRemoteUrl(remote)?.provider === "github";
}

/** Whether `remote` is an HTTPS github.com repository: where git would use the stored token. */
export function isGitHubHttpsRemote(remote: string): boolean {
  return /^https:\/\//i.test(remote) && isGitHubRemote(remote);
}

/**
 * The error to fail with when `env` selects a stored connection already marked
 * for re-authorization. Reads stored state only; never refreshes.
 */
export function storedGitHubReauthError(env: Env): GitHubReauthRequiredError | undefined {
  const auth = resolveGitHubAuth(env);
  if (auth?.kind !== "oauth" || !auth.credential.needsReauth) return undefined;
  if (env.GITHUB_APP_ID && (env.GITHUB_APP_PRIVATE_KEY_PATH || env.GITHUB_APP_PRIVATE_KEY_BASE64)) {
    return undefined;
  }
  // Only a person connecting again fixes this: never `internal` or transient.
  return tagOutcomeClass(new GitHubReauthRequiredError(auth.scope.team), "environment", {
    definite: true,
  });
}

/**
 * Preflight of a run against `remote`: refresh a stored connection that is due,
 * so a grant revoked since the last run is found now rather than after the
 * agent. A transient refresh failure passes.
 *
 * @throws {GitHubReauthRequiredError} When the connection needs authorizing again
 */
export async function assertGitHubConnectionUsable(remote: string, env: Env): Promise<void> {
  if (!isGitHubRemote(remote)) return;
  await refreshGitHubToken(env);
  const error = storedGitHubReauthError(env);
  if (error) throw error;
}
