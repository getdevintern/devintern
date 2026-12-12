/**
 * GitHub user token store: `<workspace>/credentials/github.json`, or
 * `github-<team>.json` for a team-scoped connection. Owner-only files, written
 * atomically under a per-credential lock (see `../credential-store`).
 */

import { readFileSync } from "node:fs";

import {
  credentialFilePath,
  withCredentialLock,
  writeCredentialFile,
} from "../credential-store/index.ts";

/** Contents of one stored GitHub App user authorization. */
export interface GitHubOAuthCredential {
  version: 1;
  /** `ghu_` user access token; lasts 8 hours unless the App's tokens do not expire. */
  accessToken: string;
  /** `ghr_` refresh token; rotates on every refresh. Absent for a non-expiring token. */
  refreshToken?: string;
  /** Access token expiry, epoch milliseconds. Absent means it is never refreshed. */
  expiresAt?: number;
  /** Refresh token expiry, epoch milliseconds, when GitHub reported it. */
  refreshTokenExpiresAt?: number;
  /**
   * GitHub user that authorized; PRs, comments and commits appear as it. Both
   * are absent until GitHub's `GET /user` has answered (see `./identity`).
   */
  userId?: number;
  login?: string;
  /** GitHub App the tokens belong to. */
  clientId: string;
  /** `state` of the authorization that created it, so a waiting command can recognise its own. */
  authorizationState?: string;
  /** GitHub rejected the refresh token; the user has to connect again. */
  needsReauth?: boolean;
}

/** The GitHub user behind a connection. */
export interface GitHubIdentity {
  login: string;
  userId: number;
}

/** The identity fields of an external object, keeping only usable values. */
export function parseGitHubIdentityFields(data: {
  login?: unknown;
  userId?: unknown;
}): Partial<GitHubIdentity> {
  const { login, userId } = data;
  return {
    ...(typeof login === "string" && login.trim() ? { login: login.trim() } : {}),
    ...(typeof userId === "number" && Number.isInteger(userId) && userId > 0 ? { userId } : {}),
  };
}

/** The identity, only when both fields are known. */
export function githubIdentityOf(
  credential: Pick<GitHubOAuthCredential, "login" | "userId">,
): GitHubIdentity | null {
  const { login, userId } = parseGitHubIdentityFields(credential);
  return login !== undefined && userId !== undefined ? { login, userId } : null;
}

/** Which stored credential: a workspace, and optionally one of its teams. */
export interface GitHubCredentialScope {
  workspaceDir: string;
  team?: string;
}

/**
 * Path of the credential file for a scope.
 *
 * @throws When the team name cannot be used as a file name
 */
export function githubOAuthCredentialPath(scope: GitHubCredentialScope): string {
  return credentialFilePath("GitHub", scope);
}

const REQUIRED_STRINGS = ["accessToken", "clientId"];

function parseCredential(value: unknown): GitHubOAuthCredential | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  if (data.version !== 1) return null;
  if (data.expiresAt !== undefined && typeof data.expiresAt !== "number") return null;
  if (data.refreshToken !== undefined && typeof data.refreshToken !== "string") return null;
  if (REQUIRED_STRINGS.some((key) => typeof data[key] !== "string")) return null;
  const { login, userId, ...rest } = data;
  return {
    ...rest,
    ...parseGitHubIdentityFields({ login, userId }),
  } as unknown as GitHubOAuthCredential;
}

/** The stored credential, or null when there is none or it cannot be read. */
export function loadGitHubOAuthCredential(
  scope: GitHubCredentialScope,
): GitHubOAuthCredential | null {
  try {
    return parseCredential(JSON.parse(readFileSync(githubOAuthCredentialPath(scope), "utf8")));
  } catch {
    return null;
  }
}

/** Atomic owner-only write (temp file + rename). Call only while holding the lock. */
export function writeGitHubOAuthCredential(
  credential: GitHubOAuthCredential,
  scope: GitHubCredentialScope,
): void {
  writeCredentialFile(githubOAuthCredentialPath(scope), credential);
}

/** Run `fn` while holding the cross-process lock for one credential file. */
export async function withGitHubCredentialLock<T>(
  scope: GitHubCredentialScope,
  fn: () => Promise<T>,
): Promise<T> {
  return withCredentialLock("GitHub", githubOAuthCredentialPath(scope), fn);
}

/** Store a credential (mode 0600, atomic, under the lock). */
export async function saveGitHubOAuthCredential(
  credential: GitHubOAuthCredential,
  scope: GitHubCredentialScope,
): Promise<void> {
  await withGitHubCredentialLock(scope, async () => {
    writeGitHubOAuthCredential(credential, scope);
  });
}
