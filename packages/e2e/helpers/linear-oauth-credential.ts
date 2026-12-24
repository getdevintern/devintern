/**
 * Seed the Linear OAuth connection `devintern worker connect linear` would
 * have stored: `<workspace>/credentials/linear.json`, owner-only. By default
 * the access token is far from expiry, so the worker never asks the relay to
 * refresh it.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Path of the workspace-wide Linear credential under a workspace directory. */
export function linearCredentialPath(workspaceDir: string): string {
  return join(workspaceDir, "credentials", "linear.json");
}

/** Write a fake OAuth connection for `accessToken`, non-expiring unless overridden. */
export function writeLinearOAuthCredential(
  workspaceDir: string,
  accessToken: string,
  overrides: { refreshToken?: string; expiresAt?: number } = {},
): void {
  const path = linearCredentialPath(workspaceDir);
  mkdirSync(join(workspaceDir, "credentials"), { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        version: 1,
        accessToken,
        refreshToken: `${accessToken}-refresh`,
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        organizationId: "e2e-org",
        organizationName: "E2E Org",
        appUserId: "fake-app-user",
        scopes: ["read", "write", "app:assignable", "app:mentionable"],
        clientId: "e2e-linear-client",
        ...overrides,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
}
