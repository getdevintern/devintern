/**
 * Seed and read the Sentry integration credential
 * (`<workspace>/credentials/sentry.json`, version 1, mode 0600) the way
 * `packages/code/src/lib/observability/sentry-oauth-store.ts` stores it, so a
 * test can start from a connected installation without the browser hand-off.
 * The tokens are synthetic; {@link readSentryInstallationState} never returns them.
 */

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SeededSentryInstallation {
  installationId: string;
  orgSlug: string;
  accessToken: string;
  refreshToken: string;
  /** When the tokens were saved (ISO); an uninstall older than this is ignored. */
  connectedAt?: string;
  /** Access token expiry (epoch ms); default a day ahead, so no refresh is attempted. */
  expiresAt?: number;
  /** The authorization is stored as dead. */
  needsReauth?: boolean;
  /** Last recovery attempt (epoch ms). */
  recoveryCheckedAt?: number;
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

/** SHA-256 of a token, so a test can compare stored tokens without printing them. */
export function tokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** A stored installation as a test may look at it: digests and flags, never a token. */
export interface SentryInstallationDetails extends SentryInstallationState {
  expiresAt: number;
  /** Whether `recoveryCheckedAt` is stored. */
  hasRecoveryCheckedAt: boolean;
  recoveryCheckedAt: number | undefined;
  accessTokenDigest: string;
  refreshTokenDigest: string;
  /** The credential file's permission bits. */
  fileMode: number;
}

export function readSentryInstallationDetails(
  workspaceDir: string,
  installationId: string,
): SentryInstallationDetails {
  const path = sentryCredentialFile(workspaceDir);
  const data = JSON.parse(readFileSync(path, "utf8")) as {
    installations: Array<{
      installationId: string;
      orgSlug: string;
      needsReauth?: boolean;
      expiresAt: number;
      recoveryCheckedAt?: number;
      accessToken: string;
      refreshToken: string;
    }>;
  };
  const entry = data.installations.find((candidate) => candidate.installationId === installationId);
  if (!entry) throw new Error(`No stored Sentry installation ${installationId}`);
  return {
    installationId: entry.installationId,
    orgSlug: entry.orgSlug,
    needsReauth: entry.needsReauth === true,
    expiresAt: entry.expiresAt,
    hasRecoveryCheckedAt: typeof entry.recoveryCheckedAt === "number",
    recoveryCheckedAt: entry.recoveryCheckedAt,
    accessTokenDigest: tokenDigest(entry.accessToken),
    refreshTokenDigest: tokenDigest(entry.refreshToken),
    fileMode: statSync(path).mode & 0o777,
  };
}
