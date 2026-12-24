/**
 * Seed the GitHub App user connection DevIntern stores at
 * `<workspace>/credentials/github.json`: owner-only, in a 0700 `credentials/`
 * directory. Mirrors `GitHubOAuthCredential` in
 * `packages/task-trackers/src/github-oauth/store.ts`.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface GitHubOAuthCredentialFixture {
  version: 1;
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds. Absent means the token does not expire. */
  expiresAt?: number;
  refreshTokenExpiresAt?: number;
  userId: number;
  login: string;
  clientId: string;
  needsReauth?: boolean;
}

/** Path of the workspace-wide GitHub credential under a workspace directory. */
export function githubCredentialPath(workspaceDir: string): string {
  return join(workspaceDir, "credentials", "github.json");
}

export function writeGitHubOAuthCredential(
  workspaceDir: string,
  credential: GitHubOAuthCredentialFixture,
): void {
  const path = githubCredentialPath(workspaceDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  writeFileSync(path, `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function readGitHubOAuthCredential(workspaceDir: string): GitHubOAuthCredentialFixture {
  return JSON.parse(
    readFileSync(githubCredentialPath(workspaceDir), "utf8"),
  ) as GitHubOAuthCredentialFixture;
}
