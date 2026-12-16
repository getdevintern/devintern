/**
 * Getting an authorized Sentry installation: reuse a saved one, claim an install
 * started in Sentry, or start one here and wait (or record it) until the person
 * approved it in the browser.
 */

import { canOpenBrowser, openBrowser } from "@devintern/auth";

import {
  findSentryInstallation,
  loadSentryInstallations,
  saveSentryInstallation,
  sentryCredentialPath,
  SentryTokenError,
} from "../observability/sentry-oauth-store";
import type { SentryInstallation } from "../observability/sentry-oauth-store";
import {
  clearPendingSentryAuthorization,
  SentryIntegrationNotAllowedError,
  loadPendingSentryAuthorization,
  pollSentryAuthorization,
  startSentryAuthorization,
} from "../relay/sentry-oauth";
import type { PendingSentryAuthorization, SentryRelayDeps } from "../relay/sentry-oauth";
import { connectWorkerIdentity } from "../relay/connect-worker";
import { SENTRY_INTEGRATION_UNAVAILABLE_CODE } from "../relay/sentry-integration-availability";
import { claimSentryInstall, exchangeSentryAuthorization } from "../relay/sentry-oauth-token";
import type { SentryExchangeResult } from "../relay/sentry-oauth-token";
import { recordSentryRegistration } from "../relay/sentry-register";
import { ensureRelayToken } from "../relay/state";
import { verifySentryInstallation } from "./sentry-integration-api";

const POLL_INTERVAL_MS = 3000;

export interface SentryAuthorizeOptions {
  workspaceDir: string;
  relayUrl: string;
  /** The DevIntern session; rejects when nobody is signed in. */
  getAccessToken: () => Promise<string>;
  /** Set when a person can answer questions; without it only the flags are used. */
  prompt?: (question: string) => Promise<string>;
  log: (message: string) => void;
  organization?: string;
  /** The one-time code shown after installing from Sentry. */
  claim?: string;
  /** Print the install URL and stop. */
  noWait?: boolean;
  /** Finish the install an earlier run started. */
  resume?: boolean;
  /** Move an installation another DevIntern account connected to this one. */
  takeover?: boolean;
  fetchImpl?: typeof fetch;
  /** Opens the install page (tests); defaults to the system browser when there is one. */
  openUrl?: (url: string) => Promise<void>;
  pollIntervalMs?: number;
}

/** An installation this run can use. */
export interface AuthorizedSentry {
  installation: SentryInstallation;
  /** The relay bound the installation during this run's exchange. */
  registered: boolean;
}

export type SentryAuthorizationOutcome =
  /** A person has to approve the install; `checked` when `--status` found it unapproved. */
  | { status: "authorize"; installUrl: string; expiresAt: number; checked: boolean }
  /** The person chose an auth token instead. */
  | { status: "use_token" }
  | { status: "not_signed_in"; error: string }
  | { status: "failed"; code: string; error: string; missing?: string[] };

export type SentryFailure = Extract<SentryAuthorizationOutcome, { status: "failed" }>;

export function sentryFailure(code: string, error: string, missing?: string[]): SentryFailure {
  return { status: "failed", code, error, ...(missing ? { missing } : {}) };
}

/**
 * The saved installation to reuse: the one for `--org`, or the only one there is.
 * With several, picking the healthy one would hide the one that needs installing again.
 */
function savedInstallation(options: SentryAuthorizeOptions): SentryInstallation | undefined {
  const { workspaceDir, organization } = options;
  if (organization) {
    const found = findSentryInstallation(workspaceDir, organization);
    return found?.needsReauth ? undefined : found;
  }
  const [only, ...others] = loadSentryInstallations(workspaceDir);
  return others.length === 0 && !only?.needsReauth ? only : undefined;
}

/** False when the relay did not register, or it cannot be recorded: the caller registers. */
function recordExchangeRegistration(
  exchange: SentryExchangeResult,
  options: SentryAuthorizeOptions,
): boolean {
  if (!exchange.registrations) return false;
  try {
    recordSentryRegistration(exchange.registrations, options.workspaceDir);
    return true;
  } catch {
    return false;
  }
}

/** Save the tokens at once: the relay hands them out only once. */
async function saveInstallation(
  exchange: SentryExchangeResult,
  options: SentryAuthorizeOptions,
): Promise<AuthorizedSentry> {
  const { installation } = exchange;
  await saveSentryInstallation(options.workspaceDir, installation);
  await verifySentryInstallation(installation, options.fetchImpl);
  options.log(
    `✅ Sentry integration authorized for "${installation.orgSlug}"; tokens stored in ` +
      `${sentryCredentialPath(options.workspaceDir)} (mode 0600).`,
  );
  return { installation, registered: recordExchangeRegistration(exchange, options) };
}

async function redeemClaim(
  claimCode: string,
  relay: SentryRelayDeps,
  options: SentryAuthorizeOptions,
): Promise<AuthorizedSentry | SentryFailure> {
  let exchange: SentryExchangeResult;
  try {
    await claimSentryInstall(claimCode, relay);
    exchange = await exchangeSentryAuthorization({ claimCode }, relay);
  } catch (error) {
    const code =
      error instanceof SentryTokenError && error.code === SENTRY_INTEGRATION_UNAVAILABLE_CODE
        ? SENTRY_INTEGRATION_UNAVAILABLE_CODE
        : "sentry_claim_failed";
    return sentryFailure(code, `${(error as Error).message}.`);
  }
  return saveInstallation(exchange, options);
}

/** A refusal that retrying the same authorization cannot get past. */
function isFinalRefusal(error: unknown): boolean {
  if (!(error instanceof SentryTokenError)) return false;
  // A 500, but Sentry has already spent the code: only installing again helps.
  if (error.code === "sentry_installation_not_saved") return true;
  return (
    error.status < 500 &&
    error.status !== 429 &&
    error.code !== "sentry_installation_owned_by_other_account"
  );
}

async function exchangeApproved(
  pending: PendingSentryAuthorization,
  relay: SentryRelayDeps,
  options: SentryAuthorizeOptions,
): Promise<AuthorizedSentry | SentryFailure> {
  let exchange: SentryExchangeResult;
  try {
    exchange = await exchangeSentryAuthorization(
      { state: pending.state },
      { ...relay, takeover: relay.takeover || pending.takeover },
    );
  } catch (error) {
    const final = isFinalRefusal(error);
    if (final) clearPendingSentryAuthorization(options.workspaceDir, pending.state);
    return sentryFailure(
      "sentry_authorization_failed",
      `${(error as Error).message}.` +
        (final ? "" : " The approval is kept; finish with `--status`."),
    );
  }
  const saved = await saveInstallation(exchange, options);
  clearPendingSentryAuthorization(options.workspaceDir, pending.state);
  return saved;
}

function ended(
  status: "denied" | "expired",
  pending: PendingSentryAuthorization,
  options: SentryAuthorizeOptions,
): SentryFailure {
  clearPendingSentryAuthorization(options.workspaceDir, pending.state);
  return status === "denied"
    ? sentryFailure("authorization_denied", "Sentry did not authorize the installation.")
    : sentryFailure(
        "authorization_expired",
        "The Sentry authorization expired. Run `devintern worker connect sentry` again.",
      );
}

/** `--status`: check the recorded install once and finish it when approved. */
async function resumeAuthorization(
  relay: SentryRelayDeps,
  options: SentryAuthorizeOptions,
): Promise<AuthorizedSentry | SentryAuthorizationOutcome> {
  const pending = loadPendingSentryAuthorization(options.workspaceDir);
  if (!pending || pending.relayUrl !== relay.relayUrl) {
    return sentryFailure(
      "no_pending_authorization",
      "No Sentry authorization is waiting. Start one with `devintern worker connect sentry --no-wait`.",
    );
  }
  const status = await pollSentryAuthorization(pending, relay);
  if (status === "authorized") return exchangeApproved(pending, relay, options);
  if (status !== "pending") return ended(status, pending, options);
  return {
    status: "authorize",
    installUrl: pending.authorizeUrl,
    expiresAt: pending.expiresAt,
    checked: true,
  };
}

/** Open the install page and wait for the person to approve it. */
async function waitForApproval(
  pending: PendingSentryAuthorization,
  relay: SentryRelayDeps,
  options: SentryAuthorizeOptions,
): Promise<AuthorizedSentry | SentryFailure> {
  options.log("Install the DevIntern integration in Sentry, then confirm on the DevIntern page:");
  options.log(`   ${pending.authorizeUrl}`);
  if (options.openUrl || canOpenBrowser()) {
    await (options.openUrl ?? openBrowser)(pending.authorizeUrl).catch(() => {});
  }
  options.log("⏳ Waiting for approval (Ctrl+C to stop; `--status` finishes it later)...");
  for (;;) {
    const status = await pollSentryAuthorization(pending, relay);
    if (status === "authorized") return exchangeApproved(pending, relay, options);
    if (status !== "pending") return ended(status, pending, options);
    if (Date.now() >= pending.expiresAt) return ended("expired", pending, options);
    await Bun.sleep(options.pollIntervalMs ?? POLL_INTERVAL_MS);
  }
}

async function startOrClaim(
  relay: SentryRelayDeps,
  options: SentryAuthorizeOptions,
): Promise<AuthorizedSentry | SentryAuthorizationOutcome> {
  if (options.resume) return resumeAuthorization(relay, options);
  let claim = options.claim?.trim();
  const prompt = options.noWait ? undefined : options.prompt;
  if (!claim && prompt) {
    claim = (
      await prompt(
        "Claim code if Sentry showed you one (Enter to install from here, 'token' for an auth token): ",
      )
    ).trim();
    if (claim.toLowerCase() === "token") return { status: "use_token" };
  }
  if (claim) return redeemClaim(claim, relay, options);
  const pending = await startSentryAuthorization(relay);
  if (prompt) return waitForApproval(pending, relay, options);
  return {
    status: "authorize",
    installUrl: pending.authorizeUrl,
    expiresAt: pending.expiresAt,
    checked: false,
  };
}

/** Reuse a saved installation, or walk through authorizing one. */
export async function authorizeSentry(
  options: SentryAuthorizeOptions,
): Promise<AuthorizedSentry | SentryAuthorizationOutcome> {
  const { workspaceDir, fetchImpl } = options;
  // `--status` with nothing waiting: an earlier run already exchanged the approval,
  // then stopped on something else (such as a missing `--repo`).
  const resuming = options.resume && loadPendingSentryAuthorization(workspaceDir);
  if (!options.claim && !options.noWait && !resuming && !options.takeover) {
    const saved = savedInstallation(options);
    if (saved) {
      options.log(`   Using the Sentry integration installed in "${saved.orgSlug}".`);
      return { installation: saved, registered: false };
    }
  }
  let accessToken: string;
  try {
    accessToken = await options.getAccessToken();
  } catch (error) {
    return { status: "not_signed_in", error: (error as Error).message };
  }
  const relayUrl = options.relayUrl.replace(/\/+$/, "");
  try {
    // The relay pairing also records which relay later refreshes go to.
    const relayDeps = { workingDir: workspaceDir, relayUrl, fetchImpl };
    await ensureRelayToken(accessToken, relayDeps);
    // The relay only honors `takeover` together with a worker id.
    const identity = await connectWorkerIdentity("sentry", {
      ...relayDeps,
      accessToken,
      relayDeps,
      takeover: options.takeover,
    });
    if ("failed" in identity) {
      return sentryFailure("sentry_authorization_failed", "Could not register this worker.");
    }
    return await startOrClaim(
      { ...relayDeps, accessToken, workerId: identity.workerId, takeover: options.takeover },
      options,
    );
  } catch (error) {
    if (error instanceof SentryIntegrationNotAllowedError) {
      return sentryFailure(SENTRY_INTEGRATION_UNAVAILABLE_CODE, error.message);
    }
    return sentryFailure("sentry_authorization_failed", (error as Error).message);
  }
}
