/**
 * Backfill of the GitHub user behind a stored connection. The relay can return
 * tokens without `login`/`userId` when GitHub's `GET /user` fails right after
 * the code exchange, so the CLI looks them up itself and persists them.
 */

import {
  githubIdentityOf,
  githubOAuthCredentialPath,
  loadGitHubOAuthCredential,
  parseGitHubIdentityFields,
  withGitHubCredentialLock,
  writeGitHubOAuthCredential,
} from "./store.ts";
import type { GitHubCredentialScope, GitHubIdentity } from "./store.ts";

const REQUEST_TIMEOUT_MS = 5_000;
/** How long one process waits before looking the user up again. */
const RETRY_AFTER_MS = 5 * 60 * 1000;

/** Next automatic attempt per credential file. */
const nextAttempt = new Map<string, number>();

export interface GitHubIdentityOptions extends GitHubCredentialScope {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

async function fetchIdentity(
  accessToken: string,
  fetchImpl: typeof fetch,
): Promise<GitHubIdentity | null> {
  const response = await fetchImpl("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "devintern",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { login?: unknown; id?: unknown } | null;
  return githubIdentityOf(parseGitHubIdentityFields({ login: body?.login, userId: body?.id }));
}

/**
 * Look up and persist the identity of a stored connection. Only the two
 * identity fields are added to whatever is stored by then, under the
 * credential lock, so tokens rotated meanwhile are kept. Never throws.
 *
 * @returns Null when the identity is not available yet
 */
export async function backfillGitHubIdentity(
  options: GitHubIdentityOptions,
): Promise<GitHubIdentity | null> {
  try {
    const before = loadGitHubOAuthCredential(options);
    if (!before) return null;
    const stored = githubIdentityOf(before);
    if (stored) return stored;
    const identity = await fetchIdentity(before.accessToken, options.fetchImpl ?? fetch);
    if (!identity) return null;
    return await withGitHubCredentialLock(options, async () => {
      const latest = loadGitHubOAuthCredential(options);
      // Connected again meanwhile: possibly as another user.
      if (!latest || latest.authorizationState !== before.authorizationState) return null;
      writeGitHubOAuthCredential({ ...latest, ...identity }, options);
      return identity;
    });
  } catch {
    return null;
  }
}

/** {@link backfillGitHubIdentity}, at most once per retry interval. */
export async function backfillGitHubIdentityIfDue(options: GitHubIdentityOptions): Promise<void> {
  const credential = loadGitHubOAuthCredential(options);
  if (!credential || githubIdentityOf(credential)) return;
  const now = (options.now ?? Date.now)();
  const path = githubOAuthCredentialPath(options);
  if (now < (nextAttempt.get(path) ?? 0)) return;
  nextAttempt.set(path, now + RETRY_AFTER_MS);
  await backfillGitHubIdentity(options);
}
