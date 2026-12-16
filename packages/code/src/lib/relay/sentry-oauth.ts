/**
 * Starting a Sentry integration install from the terminal: the relay returns the
 * install URL bound to a `state`, the person approves it in the browser, and the
 * CLI polls until the relay holds the authorization code. The unfinished attempt
 * is remembered so `--status` can finish it later.
 *
 * Installs started from Sentry's own directory have no `state`; they are claimed
 * with a one-time code instead (see `sentry-oauth-token.ts`).
 */

import { randomBytes } from "crypto";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { dirname, join } from "path";

import { writeFileAtomic } from "../init/worker-init-fs";
import {
  SENTRY_INTEGRATION_NOT_ALLOWED,
  SENTRY_INTEGRATION_UNAVAILABLE,
  SENTRY_INTEGRATION_UNAVAILABLE_CODE,
} from "./sentry-integration-availability";
import { connectRequest, relayConfigDir, relayResponseError, workerFields } from "./state";
import type { RelayConnectDeps } from "./state";

/** An install that was started and has not finished. */
export interface PendingSentryAuthorization {
  state: string;
  authorizeUrl: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  relayUrl: string;
  /** `--takeover` from the start; the exchange happens in a later command. */
  takeover?: boolean;
}

/** What every request of the flow needs. */
export type SentryRelayDeps = RelayConnectDeps & {
  accessToken: string;
  workingDir: string;
  relayUrl: string;
};

function pendingPath(workingDir: string): string {
  return join(relayConfigDir(workingDir), "sentry-oauth.json");
}

/** The unfinished install, or null when none was recorded or it is unreadable. */
export function loadPendingSentryAuthorization(
  workingDir: string,
): PendingSentryAuthorization | null {
  try {
    const data = JSON.parse(
      readFileSync(pendingPath(workingDir), "utf8"),
    ) as Partial<PendingSentryAuthorization>;
    return data.state && data.authorizeUrl && data.relayUrl && typeof data.expiresAt === "number"
      ? (data as PendingSentryAuthorization)
      : null;
  } catch {
    return null;
  }
}

/** Forget this attempt, leaving a newer one in place. */
export function clearPendingSentryAuthorization(workingDir: string, state: string): void {
  if (loadPendingSentryAuthorization(workingDir)?.state === state) {
    rmSync(pendingPath(workingDir), { force: true });
  }
}

/** The install address is only trusted when it is an https URL on sentry.io. */
function isSentryInstallUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === "sentry.io";
}

/** The relay does not allow this account to use the integration. */
export class SentryIntegrationNotAllowedError extends Error {
  constructor() {
    super(SENTRY_INTEGRATION_NOT_ALLOWED);
    this.name = "SentryIntegrationNotAllowedError";
  }
}

/** Ask the relay to start an install and remember it (owner-only file). */
export async function startSentryAuthorization(
  deps: SentryRelayDeps,
): Promise<PendingSentryAuthorization> {
  const state = randomBytes(32).toString("base64url");
  const response = await connectRequest(
    deps.accessToken,
    { action: "sentry-oauth-start", state, ...workerFields(deps) },
    deps,
  );
  if (!response.ok) {
    if (response.status === 403) {
      const body = (await response
        .clone()
        .json()
        .catch(() => null)) as { code?: unknown } | null;
      if (body?.code === SENTRY_INTEGRATION_UNAVAILABLE_CODE) {
        throw new SentryIntegrationNotAllowedError();
      }
    }
    const error = await relayResponseError(response);
    if (response.status === 503 || error.message.includes("unsupported action")) {
      throw new Error(`${SENTRY_INTEGRATION_UNAVAILABLE}. Use an auth token with --token instead.`);
    }
    throw error;
  }
  const data = (await response.json()) as Record<string, unknown>;
  const { authorizeUrl, expiresAt } = data;
  if (!isSentryInstallUrl(authorizeUrl) || typeof expiresAt !== "number") {
    throw new Error("The relay returned an invalid Sentry authorization");
  }
  const pending: PendingSentryAuthorization = {
    state,
    authorizeUrl,
    expiresAt,
    relayUrl: deps.relayUrl,
    ...(deps.takeover ? { takeover: true } : {}),
  };
  const path = pendingPath(deps.workingDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, `${JSON.stringify(pending, null, 2)}\n`, 0o600);
  return pending;
}

export type SentryAuthorizationStatus = "pending" | "authorized" | "denied" | "expired";

/**
 * Check an install once. Relay trouble that can pass (network, 429, 5xx) reads
 * as still pending.
 */
export async function pollSentryAuthorization(
  pending: PendingSentryAuthorization,
  deps: SentryRelayDeps,
): Promise<SentryAuthorizationStatus> {
  let response: Response;
  try {
    response = await connectRequest(
      deps.accessToken,
      { action: "sentry-oauth-poll", state: pending.state },
      deps,
    );
  } catch {
    return "pending";
  }
  if (response.status === 429 || response.status >= 500) return "pending";
  if (!response.ok) throw await relayResponseError(response);
  const { status } = (await response.json()) as { status?: unknown };
  return status === "authorized" || status === "denied" || status === "expired"
    ? status
    : "pending";
}
