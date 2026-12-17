/**
 * GitHub user authorization (OAuth through the DevIntern AI GitHub App): start
 * it at the relay, remember it so `--status` can finish it later, poll until
 * the person approved it, then exchange and store the tokens. The relay holds
 * the client secret and the authorization code; it stores no GitHub tokens.
 */

import { randomBytes } from "crypto";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { dirname, join } from "path";

import {
  getGitHubIdentity,
  loadGitHubOAuthCredential,
  saveGitHubOAuthCredential,
} from "@devintern/task-trackers";

import { writeFileAtomic } from "../init/worker-init-fs";
import { createCapabilityProbe } from "./capability-probe";
import type { CapabilityOptions, CapabilitySupport } from "./capability-probe";
import { exchangeGitHubOAuthToken } from "./github-oauth-token";
import {
  connectRequest,
  ensureRelayToken,
  parseOwnershipConflicts,
  relayConfigDir,
  relayResponseError,
  resolveRelayUrl,
  workerFields,
} from "./state";
import type { RelayConnectDeps, RelayOwnershipConflict } from "./state";

export const GITHUB_OAUTH_UNAVAILABLE = "GitHub sign-in isn't available on this relay yet";

const capability = createCapabilityProbe("githubUserTokens");

/** Ask the relay once per process whether it can issue GitHub user tokens. */
export function githubOAuthSupport(
  relayUrl: string = resolveRelayUrl(),
  options: CapabilityOptions = {},
): Promise<CapabilitySupport> {
  return capability.support(relayUrl, options);
}

/** Record an answer for a relay without asking it. */
export function markGitHubOAuthSupport(relayUrl: string, support: "no" | "unknown"): void {
  capability.mark(relayUrl, support);
}

/** Forget cached answers (tests). */
export function resetGitHubOAuthAvailability(): void {
  capability.reset();
}

/** A GitHub authorization that started and has not finished. */
export interface PendingGitHubAuthorization {
  state: string;
  clientId: string;
  authorizeUrl: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  relayUrl: string;
  team?: string;
  /** The relay reported the approval; the exchange is left. */
  authorized?: boolean;
  /** The App pairing in front of this sign-in was refused, so `--status` reports that too. */
  ownershipConflict?: GitHubOwnershipConflict;
}

/** An App pairing refused because other workers on the account serve the repositories. */
export interface GitHubOwnershipConflict {
  error: string;
  conflicts: RelayOwnershipConflict[];
}

/** Options shared by every step of the flow. */
export interface GitHubOAuthOptions {
  /** DevIntern session token for the relay. */
  accessToken: string;
  workingDir: string;
  team?: string;
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  workerId?: string;
  /** Recorded with a sign-in this starts. */
  ownershipConflict?: GitHubOwnershipConflict;
}

/** Machine-readable reason a GitHub authorization cannot finish. */
export class GitHubAuthorizationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "GitHubAuthorizationError";
  }
}

function relayDeps(options: GitHubOAuthOptions): RelayConnectDeps {
  return {
    workingDir: options.workingDir,
    relayUrl: options.relayUrl,
    fetchImpl: options.fetchImpl,
    workerId: options.workerId,
  };
}

function currentRelayUrl(options: GitHubOAuthOptions): string {
  return (options.relayUrl ?? resolveRelayUrl()).replace(/\/+$/, "");
}

function pendingPath(workingDir: string, team: string | undefined): string {
  return join(relayConfigDir(workingDir), `github-oauth${team ? `-${team}` : ""}.json`);
}

/** Remember an unfinished authorization (owner-only file). */
export function savePendingGitHubAuthorization(
  pending: PendingGitHubAuthorization,
  workingDir: string,
): void {
  const path = pendingPath(workingDir, pending.team);
  mkdirSync(dirname(path), { recursive: true });
  // Atomic: a waiting command reads this while another one rewrites it.
  writeFileAtomic(path, `${JSON.stringify(pending, null, 2)}\n`, 0o600);
}

function parseOwnershipConflict(value: unknown): GitHubOwnershipConflict | null {
  if (typeof value !== "object" || value === null) return null;
  const { error, conflicts } = value as Record<string, unknown>;
  if (typeof error !== "string") return null;
  return { error, conflicts: parseOwnershipConflicts(conflicts) };
}

function parsePending(value: unknown): PendingGitHubAuthorization | null {
  if (typeof value !== "object" || value === null) return null;
  const { state, clientId, authorizeUrl, expiresAt, relayUrl, team, authorized, ...rest } =
    value as Record<string, unknown>;
  const ownershipConflict = parseOwnershipConflict(rest.ownershipConflict);
  if (
    typeof state !== "string" ||
    typeof clientId !== "string" ||
    typeof authorizeUrl !== "string" ||
    typeof expiresAt !== "number" ||
    typeof relayUrl !== "string"
  ) {
    return null;
  }
  return {
    state,
    clientId,
    authorizeUrl,
    expiresAt,
    relayUrl,
    ...(typeof team === "string" ? { team } : {}),
    ...(authorized === true ? { authorized: true } : {}),
    ...(ownershipConflict ? { ownershipConflict } : {}),
  };
}

/** The unfinished authorization, or null when none was recorded or it is unreadable. */
export function loadPendingGitHubAuthorization(
  workingDir: string,
  team?: string,
): PendingGitHubAuthorization | null {
  try {
    return parsePending(JSON.parse(readFileSync(pendingPath(workingDir, team), "utf8")));
  } catch {
    return null;
  }
}

/** Forget this attempt, leaving a newer attempt for the same team alone. */
export function clearPendingGitHubAuthorization(
  workingDir: string,
  pending: PendingGitHubAuthorization,
): void {
  if (loadPendingGitHubAuthorization(workingDir, pending.team)?.state === pending.state) {
    rmSync(pendingPath(workingDir, pending.team), { force: true });
  }
}

/** Drop the recorded ownership conflict once a pairing went through. */
export function clearPendingGitHubOwnershipConflict(workingDir: string, team?: string): void {
  const pending = loadPendingGitHubAuthorization(workingDir, team);
  if (!pending?.ownershipConflict) return;
  const { ownershipConflict: _resolved, ...rest } = pending;
  savePendingGitHubAuthorization(rest, workingDir);
}

/** The authorize address is only trusted when it is an https URL on github.com. */
function isGitHubUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && url.hostname === "github.com";
}

/** The relay's `clientId` when it sends one; the deployed relay only puts it in the URL. */
function startClientId(clientId: unknown, authorizeUrl: string): string | null {
  if (typeof clientId === "string" && clientId) return clientId;
  return new URL(authorizeUrl).searchParams.get("client_id") || null;
}

function parseStartResponse(body: unknown): {
  authorizeUrl: string;
  clientId: string;
  expiresAt: number;
} {
  const data = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const { authorizeUrl } = data;
  const clientId = isGitHubUrl(authorizeUrl) ? startClientId(data.clientId, authorizeUrl) : null;
  const expiresAt =
    typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : data.expiresAt;
  if (
    !isGitHubUrl(authorizeUrl) ||
    clientId === null ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    throw new Error("relay returned an invalid GitHub authorization");
  }
  return { authorizeUrl, clientId, expiresAt };
}

/** Ask the relay to start an authorization and remember it. */
export async function startGitHubAuthorization(
  options: GitHubOAuthOptions,
): Promise<PendingGitHubAuthorization> {
  const deps = relayDeps(options);
  await ensureRelayToken(options.accessToken, deps);
  const state = randomBytes(32).toString("base64url");
  const response = await connectRequest(
    options.accessToken,
    { action: "github-oauth-start", state, team: options.team, ...workerFields(deps) },
    deps,
  );
  if (!response.ok) {
    const error = await relayResponseError(response);
    if (response.status === 400 && error.message.includes("unsupported action")) {
      capability.mark(currentRelayUrl(options), "no");
      throw new GitHubAuthorizationError(GITHUB_OAUTH_UNAVAILABLE, "github_oauth_unavailable");
    }
    throw error;
  }
  const pending: PendingGitHubAuthorization = {
    state,
    ...parseStartResponse(await response.json()),
    relayUrl: currentRelayUrl(options),
    ...(options.team ? { team: options.team } : {}),
    ...(options.ownershipConflict ? { ownershipConflict: options.ownershipConflict } : {}),
  };
  savePendingGitHubAuthorization(pending, options.workingDir);
  return pending;
}

export type GitHubAuthorizationPoll =
  | { status: "pending" }
  | { status: "authorized" }
  | { status: "denied"; error: string }
  | { status: "expired" };

/**
 * Check an authorization once. Relay trouble that can pass (network, 429,
 * 5xx) reads as still pending.
 */
export async function pollGitHubAuthorization(
  pending: PendingGitHubAuthorization,
  options: GitHubOAuthOptions,
): Promise<GitHubAuthorizationPoll> {
  if (pending.relayUrl !== currentRelayUrl(options)) {
    throw new GitHubAuthorizationError(
      "The pending GitHub sign-in belongs to a different relay; run `devintern worker connect github` again.",
      "relay_mismatch",
    );
  }
  let response: Response;
  try {
    response = await connectRequest(
      options.accessToken,
      { action: "github-oauth-poll", state: pending.state },
      relayDeps(options),
    );
  } catch {
    return { status: "pending" };
  }
  if (response.status === 429 || response.status >= 500) return { status: "pending" };
  if (!response.ok) throw await relayResponseError(response);
  const data = (await response.json()) as { status?: unknown; error?: unknown };
  if (data.status === "authorized") {
    // Keep the approval: a later `--status` goes straight to the exchange.
    savePendingGitHubAuthorization({ ...pending, authorized: true }, options.workingDir);
    return { status: "authorized" };
  }
  if (data.status === "denied") {
    return { status: "denied", error: typeof data.error === "string" ? data.error : "denied" };
  }
  return data.status === "expired" ? { status: "expired" } : { status: "pending" };
}

/** A stored GitHub connection, as the CLI reports it. */
export interface GitHubConnection {
  /** Absent while GitHub has not told us who authorized. */
  login?: string;
  team?: string;
}

/** Exchange an approved authorization for tokens and store them. */
export async function finishGitHubAuthorization(
  pending: PendingGitHubAuthorization,
  options: GitHubOAuthOptions,
): Promise<GitHubConnection> {
  const scope = { workspaceDir: options.workingDir, team: pending.team };
  const tokens = await exchangeGitHubOAuthToken(pending, {
    ...relayDeps(options),
    accessToken: options.accessToken,
  });
  await saveGitHubOAuthCredential(
    { version: 1, ...tokens, clientId: pending.clientId, authorizationState: pending.state },
    scope,
  );
  clearPendingGitHubAuthorization(options.workingDir, pending);
  const identity = await getGitHubIdentity({ ...scope, fetchImpl: options.fetchImpl });
  return {
    ...(identity ? { login: identity.login } : {}),
    ...(pending.team ? { team: pending.team } : {}),
  };
}

/** The connection this attempt already produced (in another command), if any. */
export function connectionFromAttempt(
  pending: PendingGitHubAuthorization,
  workingDir: string,
): GitHubConnection | null {
  const saved = loadGitHubOAuthCredential({ workspaceDir: workingDir, team: pending.team });
  if (saved?.authorizationState !== pending.state || saved.needsReauth) return null;
  return {
    ...(saved.login ? { login: saved.login } : {}),
    ...(pending.team ? { team: pending.team } : {}),
  };
}
