/**
 * Linear OAuth (PKCE) pairing through the relay: start the authorization,
 * remember it so `--status`/`--complete` can finish it later, poll for the
 * code, and ask the relay to exchange it and register the workspace's
 * organization. The relay holds the client secret this app needs, runs the
 * exchange and refresh, and stores no Linear tokens; the CLI keeps the PKCE
 * verifier until the exchange.
 */

import { createHash, randomBytes } from "crypto";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { dirname, join } from "path";

import {
  getLinearAccessToken,
  LinearClient,
  LinearReauthRequiredError,
  LinearTokenError,
  loadLinearOAuthCredential,
  saveLinearOAuthCredential,
} from "@devintern/task-trackers";

import { writeFileAtomic } from "../init/worker-init-fs";
import {
  LINEAR_OAUTH_UNAVAILABLE,
  LINEAR_OAUTH_UNAVAILABLE_CODE,
  markLinearOAuthUnavailable,
} from "./linear-oauth-availability";
import { parseOAuthCallback } from "./oauth-relay-common";
import { createRelayLinearRefresh, exchangeLinearOAuthToken } from "./linear-oauth-token";
import {
  connectRequest,
  ensureRelayToken,
  refreshWorkerOwned,
  relayConfigDir,
  relayResponseError,
  resolveRelayUrl,
  saveRelayState,
  workerFields,
} from "./state";
import type { RelayConnectDeps, RelayConnectState, RelayRegistration } from "./state";
import type { LinearTokenSet } from "@devintern/task-trackers";
import type { LinearExchangeRegistration, LinearExchangeResult } from "./linear-oauth-token";
import type { LinearConnectMode } from "./worker-identity";

/** A Linear authorization that started and has not finished. */
export interface PendingLinearAuthorization {
  state: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  authorizeUrl: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  relayUrl: string;
  team?: string;
  /** `--takeover` from the start; registration happens in a later command. */
  takeover?: boolean;
  /** Authorization code received but not yet exchanged. */
  code?: string;
  /** The token is saved; only the relay registration is left. */
  registrationOnly?: boolean;
}

/** Options shared by every step of the flow. */
export interface LinearOAuthOptions {
  /** DevIntern session token for the relay. */
  accessToken: string;
  workingDir: string;
  team?: string;
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  workerId?: string;
  takeover?: boolean;
  /** ` --workspace <path>` for follow-up commands, empty for the default workspace. */
  workspaceFlag?: string;
}

/**
 * Which form of `connect linear` a follow-up command should repeat. A saved
 * approval, or a `--status` run, continues with `--status` instead of asking
 * the admin to approve again.
 */
export function linearConnectMode(
  workingDir: string,
  team: string | undefined,
  flags: { apiKey?: boolean; status?: boolean },
): LinearConnectMode {
  if (flags.apiKey) return "api-key";
  const pending = loadPendingLinearAuthorization(workingDir, team);
  const resumable = pending && (flags.status || pending.code || pending.registrationOnly);
  return resumable ? "oauth-status" : "oauth";
}

/** The `connect linear` command for this team and workspace, for follow-up hints. */
export function linearConnectCommand(
  options: Pick<LinearOAuthOptions, "team" | "workspaceFlag">,
  team = options.team,
): string {
  const teamFlag = team ? ` --team ${team}` : "";
  return `devintern worker connect linear${teamFlag}${options.workspaceFlag ?? ""}`;
}

/** Machine-readable reason a Linear authorization cannot finish. */
export class LinearAuthorizationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "LinearAuthorizationError";
  }
}

/** RFC 7636 verifier and S256 challenge, plus the CSRF `state` (32 random bytes each). */
export function createPkce(): { codeVerifier: string; codeChallenge: string; state: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  return {
    codeVerifier,
    codeChallenge: codeChallengeFor(codeVerifier),
    state: randomBytes(32).toString("base64url"),
  };
}

/** `BASE64URL(SHA256(verifier))`. */
export function codeChallengeFor(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

/** Read `code`/`state` (or `error`/`state`) from a pasted callback address. */
export function parseLinearCallback(address: string) {
  return parseOAuthCallback(address);
}

function pendingPath(workingDir: string, team: string | undefined): string {
  return join(relayConfigDir(workingDir), `linear-oauth${team ? `-${team}` : ""}.json`);
}

/** Remember an unfinished authorization (owner-only file). */
function savePendingLinearAuthorization(
  pending: PendingLinearAuthorization,
  workingDir: string,
): void {
  const path = pendingPath(workingDir, pending.team);
  mkdirSync(dirname(path), { recursive: true });
  // Atomic: a waiting command reads this while another one rewrites it.
  writeFileAtomic(path, `${JSON.stringify(pending, null, 2)}\n`, 0o600);
}

/** The unfinished authorization, or null when none was recorded or it is unreadable. */
export function loadPendingLinearAuthorization(
  workingDir: string,
  team?: string,
): PendingLinearAuthorization | null {
  try {
    const data = JSON.parse(
      readFileSync(pendingPath(workingDir, team), "utf8"),
    ) as Partial<PendingLinearAuthorization>;
    const complete =
      data.state &&
      data.codeVerifier &&
      data.clientId &&
      data.redirectUri &&
      data.authorizeUrl &&
      data.relayUrl &&
      typeof data.expiresAt === "number";
    return complete ? (data as PendingLinearAuthorization) : null;
  } catch {
    return null;
  }
}

/**
 * Tokens that were exchanged but not yet saved as a credential. They live next
 * to the credentials, which sandboxed assistant agents cannot read.
 */
function exchangedTokensPath(workingDir: string, team: string | undefined): string {
  return join(workingDir, "credentials", `pending-linear${team ? `-${team}` : ""}.json`);
}

function saveExchangedTokens(
  tokens: LinearTokenSet,
  pending: PendingLinearAuthorization,
  workingDir: string,
): void {
  const path = exchangedTokensPath(workingDir, pending.team);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, JSON.stringify({ state: pending.state, tokens }), 0o600);
}

/** Tokens an earlier attempt at this authorization already received. */
function loadExchangedTokens(
  pending: PendingLinearAuthorization,
  workingDir: string,
): LinearTokenSet | null {
  try {
    const data = JSON.parse(
      readFileSync(exchangedTokensPath(workingDir, pending.team), "utf8"),
    ) as { state?: unknown; tokens?: LinearTokenSet };
    return data.state === pending.state && data.tokens ? data.tokens : null;
  } catch {
    return null;
  }
}

/** Forget this attempt's files, leaving those of a newer attempt for the same team. */
export function clearPendingLinearAuthorization(
  workingDir: string,
  pending: PendingLinearAuthorization,
): void {
  if (loadPendingLinearAuthorization(workingDir, pending.team)?.state === pending.state) {
    rmSync(pendingPath(workingDir, pending.team), { force: true });
  }
  if (loadExchangedTokens(pending, workingDir)) {
    rmSync(exchangedTokensPath(workingDir, pending.team), { force: true });
  }
}

function relayDeps(options: LinearOAuthOptions): RelayConnectDeps {
  return {
    workingDir: options.workingDir,
    relayUrl: options.relayUrl,
    fetchImpl: options.fetchImpl,
    workerId: options.workerId,
    takeover: options.takeover,
  };
}

function currentRelayUrl(options: LinearOAuthOptions): string {
  return (options.relayUrl ?? resolveRelayUrl()).replace(/\/+$/, "");
}

/** The authorize address is only trusted when it is an https URL on linear.app. */
function isLinearUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    (url.hostname === "linear.app" || url.hostname.endsWith(".linear.app"))
  );
}

/** Ask the relay to start an authorization and remember it. */
export async function startLinearAuthorization(
  options: LinearOAuthOptions,
): Promise<PendingLinearAuthorization> {
  const deps = relayDeps(options);
  await ensureRelayToken(options.accessToken, deps);
  const { codeVerifier, codeChallenge, state } = createPkce();
  const response = await connectRequest(
    options.accessToken,
    {
      action: "linear-oauth-start",
      state,
      codeChallenge,
      team: options.team,
      ...workerFields(deps),
    },
    deps,
  );
  if (!response.ok) {
    const error = await relayResponseError(response);
    const unsupported = response.status === 400 && error.message.includes("unsupported action");
    if (unsupported || response.status === 503) {
      // A 503 can pass, so it does not prove the relay has no Linear OAuth.
      markLinearOAuthUnavailable(currentRelayUrl(options), unsupported ? "no" : "unknown");
      throw new LinearAuthorizationError(LINEAR_OAUTH_UNAVAILABLE, LINEAR_OAUTH_UNAVAILABLE_CODE);
    }
    throw error;
  }
  const data = (await response.json()) as Record<string, unknown>;
  const { authorizeUrl, clientId, redirectUri } = data;
  const expiresAt =
    typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : data.expiresAt;
  if (
    !isLinearUrl(authorizeUrl) ||
    typeof clientId !== "string" ||
    typeof redirectUri !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    throw new Error("relay returned an invalid Linear authorization");
  }
  const pending: PendingLinearAuthorization = {
    state,
    codeVerifier,
    clientId,
    redirectUri,
    authorizeUrl,
    expiresAt,
    relayUrl: currentRelayUrl(options),
    ...(options.team ? { team: options.team } : {}),
    ...(options.takeover ? { takeover: true } : {}),
  };
  savePendingLinearAuthorization(pending, options.workingDir);
  return pending;
}

export type LinearAuthorizationPoll =
  | { status: "pending" }
  | { status: "authorized"; code: string }
  | { status: "denied"; error: string }
  | { status: "expired" };

/**
 * Check an authorization once. Relay trouble that can pass (network, 429,
 * 5xx) reads as still pending.
 */
export async function pollLinearAuthorization(
  pending: PendingLinearAuthorization,
  options: LinearOAuthOptions,
): Promise<LinearAuthorizationPoll> {
  if (pending.relayUrl !== currentRelayUrl(options)) {
    throw new LinearAuthorizationError(
      `The pending authorization belongs to a different relay; run \`${linearConnectCommand(options)}\` again.`,
      "relay_mismatch",
    );
  }
  let response: Response;
  try {
    response = await connectRequest(
      options.accessToken,
      { action: "linear-oauth-poll", state: pending.state },
      relayDeps(options),
    );
  } catch {
    return { status: "pending" };
  }
  if (response.status === 429 || response.status >= 500) return { status: "pending" };
  if (!response.ok) throw await relayResponseError(response);
  const data = (await response.json()) as { status?: unknown; code?: unknown; error?: unknown };
  if (data.status === "authorized" && typeof data.code === "string") {
    // The relay hands the code out once, so keep it until it is exchanged.
    savePendingLinearAuthorization({ ...pending, code: data.code }, options.workingDir);
    return { status: "authorized", code: data.code };
  }
  if (data.status === "denied") {
    return { status: "denied", error: typeof data.error === "string" ? data.error : "denied" };
  }
  return data.status === "expired" ? { status: "expired" } : { status: "pending" };
}

/** Trade the code for tokens through the relay that holds it and the client secret. */
async function exchangeCode(
  pending: PendingLinearAuthorization,
  options: LinearOAuthOptions,
): Promise<LinearExchangeResult> {
  try {
    return await exchangeLinearOAuthToken(pending, {
      accessToken: options.accessToken,
      workingDir: options.workingDir,
      fetchImpl: options.fetchImpl,
      workerId: options.workerId,
      takeover: options.takeover || pending.takeover,
    });
  } catch (error) {
    if (error instanceof LinearTokenError) {
      // A relay that predates the token actions cannot exchange anything yet:
      // keep the approval, since updating the relay (or using the API key) fixes it.
      if (error.code === "relay_too_old") {
        throw new LinearAuthorizationError(
          `${error.message} The approval is saved; after updating the relay, run ` +
            `\`${linearConnectCommand(options, pending.team)} --status\`.`,
          "relay_too_old",
        );
      }
      // An expired DevIntern session is renewed by signing in; the approval stays.
      if (error.status === 401) {
        throw new LinearAuthorizationError(
          "The relay refused the DevIntern session. Run `devintern worker login`, then " +
            `\`${linearConnectCommand(options, pending.team)} --status\` to finish this approval.`,
          "relay_login_required",
        );
      }
      // A spent code, an unknown attempt, or a denial never starts working;
      // relay trouble (5xx, network) can be retried by `--status`.
      if (
        error.status === 400 ||
        error.status === 403 ||
        error.status === 404 ||
        error.status === 409
      ) {
        clearPendingLinearAuthorization(options.workingDir, pending);
        throw new LinearAuthorizationError(
          `${error.message}. Run \`${linearConnectCommand(options, pending.team)}\` again.`,
          "token_exchange_failed",
        );
      }
    }
    throw error;
  }
}

/**
 * Trade the code for tokens and store them with the organization they belong
 * to. A code works once, so a retry reuses the tokens it already produced.
 *
 * @returns What the relay did about registration; undefined from an older
 *          relay, or when the tokens come from an earlier attempt
 */
async function exchangeAndSave(
  pending: PendingLinearAuthorization,
  code: string,
  options: LinearOAuthOptions,
): Promise<LinearExchangeRegistration | undefined> {
  // Keep the code so `--status` can retry after `--complete` too.
  const attempt = { ...pending, code };
  savePendingLinearAuthorization(attempt, options.workingDir);
  let tokens = loadExchangedTokens(pending, options.workingDir);
  let registration: LinearExchangeRegistration | undefined;
  if (!tokens) {
    ({ tokens, registration } = await exchangeCode(attempt, options));
    saveExchangedTokens(tokens, pending, options.workingDir);
  } else if (tokens.expiresAt <= Date.now()) {
    clearPendingLinearAuthorization(options.workingDir, pending);
    throw new LinearAuthorizationError(
      `The unfinished Linear authorization expired. Run \`${linearConnectCommand(options, pending.team)}\` again.`,
      "authorization_expired",
    );
  }
  const { accessToken } = tokens;
  const viewer = await new LinearClient({
    getAccessToken: async () => accessToken,
    fetchImpl: options.fetchImpl,
  }).getViewer();
  await saveLinearOAuthCredential(
    {
      version: 1,
      ...tokens,
      organizationId: viewer.organization.id,
      organizationName: viewer.organization.name,
      appUserId: viewer.id,
      clientId: pending.clientId,
      authorizationState: pending.state,
    },
    { workspaceDir: options.workingDir, team: pending.team },
  );
  rmSync(exchangedTokensPath(options.workingDir, pending.team), { force: true });
  return registration;
}

/** Remember the source so this workspace's worker claims it on startup. */
function recordLinearRegistration(
  state: RelayConnectState,
  registrations: RelayRegistration[],
  options: LinearOAuthOptions,
): RelayConnectState {
  const sources = (state.sources ?? []).filter(
    (entry) => !(entry.source === "linear" && (entry.team ?? "") === (options.team ?? "")),
  );
  sources.push({ source: "linear", ...(options.team ? { team: options.team } : {}) });
  const next = refreshWorkerOwned({ ...state, registrations, sources }, registrations);
  saveRelayState(next, options.workingDir);
  return next;
}

/** Bind the organization to this customer/team/worker at the relay. */
async function registerLinearApp(
  linearAccessToken: string,
  options: LinearOAuthOptions,
): Promise<RelayConnectState> {
  const deps = relayDeps(options);
  const { state } = await ensureRelayToken(options.accessToken, deps);
  const response = await connectRequest(
    options.accessToken,
    {
      action: "register-linear-app",
      accessToken: linearAccessToken,
      team: options.team,
      ...workerFields(deps),
    },
    deps,
  );
  if (!response.ok) throw await relayResponseError(response);
  const data = (await response.json()) as {
    organizationId?: unknown;
    registrations?: RelayRegistration[];
  };
  if (typeof data.organizationId !== "string" || !Array.isArray(data.registrations)) {
    throw new Error("relay returned an invalid Linear app registration");
  }
  return recordLinearRegistration(state, data.registrations, options);
}

/**
 * Finish an authorization: exchange the code (unless the token is already
 * saved), register the organization unless the relay did during the exchange,
 * and forget the pending record.
 */
export async function finishLinearAuthorization(
  pending: PendingLinearAuthorization,
  code: string | undefined,
  options: LinearOAuthOptions,
): Promise<{ organizationName: string; relayUrl: string }> {
  // Keep `--takeover` with the record, so a later `--status` retry still has it.
  const takeover = options.takeover || pending.takeover;
  const record = takeover ? { ...pending, takeover } : pending;
  const scope = { workspaceDir: options.workingDir, team: pending.team };
  let registration: LinearExchangeRegistration | undefined;
  if (!pending.registrationOnly) {
    if (!code) throw new LinearAuthorizationError("No authorization code.", "no_code");
    registration = await exchangeAndSave(record, code, options);
    savePendingLinearAuthorization(
      { ...record, code: undefined, registrationOnly: true },
      options.workingDir,
    );
  }
  const credential = loadLinearOAuthCredential(scope);
  if (!credential) {
    clearPendingLinearAuthorization(options.workingDir, pending);
    throw new LinearAuthorizationError(
      `The saved Linear credential is missing. Run \`${linearConnectCommand(options, pending.team)}\` again.`,
      "no_credential",
    );
  }
  // Same failure as a 409 from `register-linear-app`; a `--takeover` rerun registers there.
  if (registration?.status === "refused") throw new Error(registration.error);
  // `--complete` exchanges at the relay that started the attempt, which may no longer be ours.
  if (registration?.status === "registered" && pending.relayUrl === currentRelayUrl(options)) {
    const { state } = await ensureRelayToken(options.accessToken, relayDeps(options));
    const next = recordLinearRegistration(state, registration.registrations, options);
    clearPendingLinearAuthorization(options.workingDir, pending);
    return { organizationName: credential.organizationName, relayUrl: next.relayUrl };
  }
  let linearAccessToken: string;
  try {
    // A late retry may need a refreshed token; the relay refreshes it.
    linearAccessToken = await getLinearAccessToken({
      ...scope,
      refreshTokens: createRelayLinearRefresh({
        accessToken: options.accessToken,
        relayUrl: pending.relayUrl,
        fetchImpl: options.fetchImpl,
      }),
    });
  } catch (error) {
    if (error instanceof LinearReauthRequiredError) {
      clearPendingLinearAuthorization(options.workingDir, pending);
    }
    throw error;
  }
  const state = await registerLinearApp(linearAccessToken, {
    ...options,
    takeover,
  });
  clearPendingLinearAuthorization(options.workingDir, pending);
  return { organizationName: credential.organizationName, relayUrl: state.relayUrl };
}
