/**
 * Sentry integration token store: `<workspace>/credentials/sentry.json`, one
 * entry per installation (organization), owner-only. Sentry needs the
 * integration's client secret for every refresh, so the caller injects a
 * relay-backed refresh. Refresh tokens rotate, so a refresh runs under the
 * file lock and is persisted before the new token is used.
 */

import { readFileSync, rmSync } from "fs";

import {
  credentialFilePath,
  withCredentialLock,
  writeCredentialFile,
} from "@devintern/task-trackers";

/** Refresh once less than this much lifetime is left. */
const REFRESH_MARGIN_MS = 10 * 60 * 1000;

/** How often a dead authorization asks the relay whether it can be recovered. */
const RECOVERY_INTERVAL_MS = 15 * 60 * 1000;

/** A token response, from whichever relay action returned it. */
export interface SentryTokenSet {
  accessToken: string;
  refreshToken: string;
  /** Access token expiry, epoch milliseconds. */
  expiresAt: number;
  scopes: string[];
}

/** One installation of the DevIntern integration in a Sentry organization. */
export interface SentryInstallation extends SentryTokenSet {
  installationId: string;
  orgSlug: string;
  /** When these tokens were first saved (ISO); absent on older records. */
  connectedAt?: string;
  /** The authorization is dead unless the relay can still recover it. */
  needsReauth?: boolean;
  /** Last time the relay was asked to recover it, epoch milliseconds. */
  recoveryCheckedAt?: number;
  /** Why, when the relay's explanation says more than "not authorized". */
  reauthReason?: string;
}

export type SentryTokenRefresh = (
  installation: SentryInstallation,
  workspaceDir: string,
) => Promise<SentryTokenSet>;

/** A token request was refused. `code` is the relay's `error` field. */
export class SentryTokenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "SentryTokenError";
  }
}

/** The stored authorization no longer works; only connecting again helps. */
export class SentryReauthRequiredError extends Error {
  constructor(
    readonly orgSlug: string,
    reason?: string,
  ) {
    super(
      reason ??
        `The Sentry integration for "${orgSlug}" is not authorized any more. Run ` +
          `\`devintern worker connect sentry --org ${orgSlug}\` to install it again.`,
    );
    this.name = "SentryReauthRequiredError";
  }
}

export function sentryCredentialPath(workspaceDir: string): string {
  return credentialFilePath("Sentry", { workspaceDir });
}

/** The relay no longer has the installation registered to this account. */
const NOT_REGISTERED = "installation_not_registered";

/**
 * The relay answers `reauth_required` once the grant is gone, including after
 * the integration was uninstalled; `invalid_grant` is Sentry's own wording.
 */
const DEAD_GRANT_CODES = new Set(["reauth_required", "invalid_grant", NOT_REGISTERED]);

function isInstallation(value: unknown): value is SentryInstallation {
  if (typeof value !== "object" || value === null) return false;
  const data = value as Record<string, unknown>;
  return (
    ["installationId", "orgSlug", "accessToken", "refreshToken"].every(
      (key) => typeof data[key] === "string",
    ) &&
    typeof data.expiresAt === "number" &&
    Array.isArray(data.scopes)
  );
}

/**
 * The stored installations, and why the file cannot be trusted to list them
 * all. A missing file has no problem. The problem never quotes the file.
 */
export function readSentryInstallations(workspaceDir: string): {
  installations: SentryInstallation[];
  problem?: { kind: "unreadable" | "invalid"; reason: string };
} {
  const invalid = (reason: string, installations: SentryInstallation[] = []) => ({
    installations,
    problem: { kind: "invalid" as const, reason },
  });
  let text: string;
  try {
    text = readFileSync(sentryCredentialPath(workspaceDir), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    if (code === "ENOENT") return { installations: [] };
    return {
      installations: [],
      problem: { kind: "unreadable", reason: `it could not be read (${code})` },
    };
  }
  let data: { version?: unknown; installations?: unknown } | null;
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    // The parser's message can quote the file, which holds tokens.
    return invalid("it is not valid JSON");
  }
  if (data?.version !== 1 || !Array.isArray(data.installations)) {
    return invalid("it is not in the expected format");
  }
  const entries: unknown[] = data.installations;
  const installations = entries.filter(isInstallation);
  const broken = entries.length - installations.length;
  return broken === 0
    ? { installations }
    : invalid(`${broken} of its ${entries.length} entries cannot be used`, installations);
}

/** Every usable stored installation; empty when there is no readable file. */
export function loadSentryInstallations(workspaceDir: string): SentryInstallation[] {
  return readSentryInstallations(workspaceDir).installations;
}

/** The installation for an organization slug (case-insensitive). */
export function findSentryInstallation(
  workspaceDir: string,
  organization: string,
): SentryInstallation | undefined {
  const wanted = organization.toLowerCase();
  return loadSentryInstallations(workspaceDir).find(
    (entry) => entry.orgSlug.toLowerCase() === wanted,
  );
}

function withLock<T>(workspaceDir: string, fn: () => Promise<T>): Promise<T> {
  return withCredentialLock("Sentry", sentryCredentialPath(workspaceDir), fn);
}

/** Replace the entry for this installation or organization. Call only while holding the lock. */
function writeInstallation(workspaceDir: string, installation: SentryInstallation): void {
  const org = installation.orgSlug.toLowerCase();
  const others = loadSentryInstallations(workspaceDir).filter(
    (entry) =>
      entry.installationId !== installation.installationId && entry.orgSlug.toLowerCase() !== org,
  );
  writeCredentialFile(sentryCredentialPath(workspaceDir), {
    version: 1,
    installations: [...others, installation],
  });
}

/** Store an installation (mode 0600, atomic, under the lock). */
export async function saveSentryInstallation(
  workspaceDir: string,
  installation: SentryInstallation,
): Promise<void> {
  await withLock(workspaceDir, async () =>
    writeInstallation(workspaceDir, { connectedAt: new Date().toISOString(), ...installation }),
  );
}

/**
 * Delete one organization's entry once `disconnect` succeeded; the file goes
 * with the last entry. Everything runs under the lock and on a fresh read, so a
 * concurrent refresh can neither rotate the tokens meanwhile nor write the
 * entry back. When `disconnect` throws, nothing is deleted.
 *
 * @param disconnect - Drops the connection at the relay
 */
export async function removeSentryInstallation(
  workspaceDir: string,
  chosen: SentryInstallation,
  disconnect: (installation: SentryInstallation) => Promise<void>,
): Promise<void> {
  await withLock(workspaceDir, async () => {
    // Connecting again while we waited may have replaced the installation id.
    const current = findSentryInstallation(workspaceDir, chosen.orgSlug) ?? chosen;
    await disconnect(current);
    const installations = loadSentryInstallations(workspaceDir).filter(
      (entry) => entry.installationId !== current.installationId,
    );
    const path = sentryCredentialPath(workspaceDir);
    if (installations.length > 0) writeCredentialFile(path, { version: 1, installations });
    else rmSync(path, { force: true });
  });
}

/** An uninstall report; the installation id is the key, the org slug a fallback. */
export interface SentryUninstall {
  /** The removed installation (always sent by the relay). */
  installationId?: string;
  /** Organization slug; the relay only includes it when Sentry sends one. */
  orgSlug?: string;
  /** When it was removed (ISO). */
  removedAt?: string;
}

function findRemoved(
  workspaceDir: string,
  uninstall: SentryUninstall,
): SentryInstallation | undefined {
  if (uninstall.installationId) {
    // An id that is not the stored one is an earlier installation.
    return loadSentryInstallations(workspaceDir).find(
      (entry) => entry.installationId === uninstall.installationId,
    );
  }
  return uninstall.orgSlug ? findSentryInstallation(workspaceDir, uninstall.orgSlug) : undefined;
}

/**
 * Flag an authorization as dead because the integration was uninstalled. A
 * report about an earlier installation (another id, or removed before the
 * saved tokens were connected) changes nothing.
 *
 * @returns The flagged installation, or undefined when none matched
 */
export async function markSentryInstallationRemoved(
  workspaceDir: string,
  uninstall: SentryUninstall,
): Promise<SentryInstallation | undefined> {
  // Nothing to lock (or create a credentials directory for) without a record.
  if (!findRemoved(workspaceDir, uninstall)) return undefined;
  return withLock(workspaceDir, async () => {
    const current = findRemoved(workspaceDir, uninstall);
    if (!current) return undefined;
    if (Date.parse(uninstall.removedAt ?? "") < Date.parse(current.connectedAt ?? "")) {
      return undefined;
    }
    const removed = { ...current, needsReauth: true, reauthReason: undefined };
    writeInstallation(workspaceDir, removed);
    return removed;
  });
}

export interface SentryAccessTokenOptions {
  workspaceDir: string;
  organization: string;
  refreshTokens: SentryTokenRefresh;
  now?: () => number;
}

/**
 * The relay can replace a lost token pair for as long as the integration is
 * installed, so a dead authorization is tried again now and then.
 */
function recoveryDue(installation: SentryInstallation, now: number): boolean {
  return now - (installation.recoveryCheckedAt ?? 0) >= RECOVERY_INTERVAL_MS;
}

function requireUsable(options: SentryAccessTokenOptions): SentryInstallation {
  const installation = findSentryInstallation(options.workspaceDir, options.organization);
  const now = (options.now ?? Date.now)();
  if (!installation || (installation.needsReauth && !recoveryDue(installation, now))) {
    throw new SentryReauthRequiredError(options.organization, installation?.reauthReason);
  }
  return installation;
}

/** Rotate the pair and persist it. Call only while holding the lock. */
async function refreshLocked(
  installation: SentryInstallation,
  options: SentryAccessTokenOptions,
): Promise<string> {
  const now = options.now ?? Date.now;
  let tokens: SentryTokenSet;
  try {
    tokens = await options.refreshTokens(installation, options.workspaceDir);
  } catch (error) {
    // Only the relay saying so proves the grant is dead; anything else may be the relay,
    // the DevIntern session, or the network, which installing again would not fix.
    if (error instanceof SentryTokenError && DEAD_GRANT_CODES.has(error.code ?? "")) {
      const reauthReason = error.code === NOT_REGISTERED ? error.message : undefined;
      writeInstallation(options.workspaceDir, {
        ...installation,
        needsReauth: true,
        reauthReason,
        recoveryCheckedAt: now(),
      });
      throw new SentryReauthRequiredError(installation.orgSlug, reauthReason);
    }
    // A transient failure inside the margin: the current token still works.
    if (!installation.needsReauth && installation.expiresAt > now()) {
      return installation.accessToken;
    }
    throw error;
  }
  writeInstallation(options.workspaceDir, {
    ...installation,
    needsReauth: undefined,
    reauthReason: undefined,
    recoveryCheckedAt: undefined,
    ...tokens,
    scopes: tokens.scopes.length > 0 ? tokens.scopes : installation.scopes,
  });
  return tokens.accessToken;
}

/**
 * A valid access token for an organization, refreshing it when less than ten
 * minutes are left. Concurrent callers share one refresh. A dead
 * authorization is refreshed too, at most once per recovery interval.
 *
 * @throws {SentryReauthRequiredError} When there is no usable authorization
 */
export async function getSentryAccessToken(options: SentryAccessTokenOptions): Promise<string> {
  const now = options.now ?? Date.now;
  const fresh = (entry: SentryInstallation) =>
    !entry.needsReauth && entry.expiresAt - now() >= REFRESH_MARGIN_MS;
  const current = requireUsable(options);
  if (fresh(current)) return current.accessToken;
  return withLock(options.workspaceDir, async () => {
    // Re-read: another process may have refreshed while we waited.
    const latest = requireUsable(options);
    return fresh(latest) ? latest.accessToken : refreshLocked(latest, options);
  });
}
