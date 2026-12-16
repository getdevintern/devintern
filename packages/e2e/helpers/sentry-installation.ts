/**
 * Seed and read the Sentry integration credential
 * (`<workspace>/credentials/sentry.json`, version 1, mode 0600) the way
 * `packages/code/src/lib/observability/sentry-oauth-store.ts` stores it, so a
 * test can start from a connected installation without the browser hand-off.
 * The tokens are synthetic; {@link readSentryInstallationState} never returns them.
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SeededSentryInstallation {
  installationId: string;
  orgSlug: string;
  accessToken: string;
  refreshToken: string;
  /** When the tokens were saved (ISO); an uninstall older than this is ignored. */
  connectedAt?: string;
}

/** The credential file's path under a workspace directory. */
export function sentryCredentialFile(workspaceDir: string): string {
  return join(workspaceDir, "credentials", "sentry.json");
}

/** Write the installations with tokens that stay fresh for a day (no refresh is attempted). */
export function writeSentryInstallations(
  workspaceDir: string,
  installations: SeededSentryInstallation[],
): void {
  const path = sentryCredentialFile(workspaceDir);
  mkdirSync(join(workspaceDir, "credentials"), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        version: 1,
        installations: installations.map((installation) => ({
          connectedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
          scopes: ["event:read", "event:write", "project:read"],
          ...installation,
        })),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
}

/** What a test may look at: the stored flag per installation, never a token. */
export interface SentryInstallationState {
  installationId: string;
  orgSlug: string;
  needsReauth: boolean;
}

export function readSentryInstallationState(workspaceDir: string): SentryInstallationState[] {
  const data = JSON.parse(readFileSync(sentryCredentialFile(workspaceDir), "utf8")) as {
    installations: Array<{ installationId: string; orgSlug: string; needsReauth?: boolean }>;
  };
  return data.installations.map((entry) => ({
    installationId: entry.installationId,
    orgSlug: entry.orgSlug,
    needsReauth: entry.needsReauth === true,
  }));
}
