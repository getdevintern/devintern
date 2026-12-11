/**
 * Jira Cloud OAuth (3LO) pairing through the relay: start the authorization,
 * remember it so `--status`/`--complete` can finish it later, and poll until
 * the person approved it. The relay holds the client secret and runs the
 * exchange and refresh (`jira-oauth-finish.ts`); it stores no Jira tokens.
 * Atlassian has no PKCE, so the CLI only generates the CSRF `state`.
 */

import { randomBytes } from "crypto";
import { mkdirSync, readFileSync, rmSync } from "fs";
import { dirname, join } from "path";

import { writeFileAtomic } from "../init/worker-init-fs";
import {
  JIRA_OAUTH_UNAVAILABLE,
  JIRA_OAUTH_UNAVAILABLE_CODE,
  markJiraOAuthUnavailable,
} from "./jira-oauth-availability";
import { parseOAuthCallback } from "./oauth-relay-common";
import {
  connectRequest,
  ensureRelayToken,
  relayConfigDir,
  relayResponseError,
  resolveRelayUrl,
  workerFields,
} from "./state";
import type { RelayConnectDeps } from "./state";
import type { JiraConnectMode } from "./worker-identity";

/** A Jira authorization that started and has not finished. */
export interface PendingJiraAuthorization {
  state: string;
  clientId: string;
  redirectUri: string;
  authorizeUrl: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  relayUrl: string;
  team?: string;
  /** `--takeover` from the start; registration happens in a later command. */
  takeover?: boolean;
  /** `--site` from an earlier run, kept so a later `--status` still has it. */
  site?: string;
  /** The relay reported the approval (or `--complete` carried it); the exchange is left. */
  authorized?: boolean;
  /** Authorization code pasted with `--complete`. */
  code?: string;
  /** The credential is saved; only the relay registration is left. */
  registrationOnly?: boolean;
}

/** Options shared by every step of the flow. */
export interface JiraOAuthOptions {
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
  /** `--site`: which Atlassian site to connect when the account has several. */
  site?: string;
  /** Asks a person to pick a site; unset when nobody can answer (headless, `--json`). */
  pickSite?: (sites: JiraSite[]) => Promise<JiraSite | undefined>;
}

/** An Atlassian site the authorizing account can use. */
export interface JiraSite {
  cloudId: string;
  url: string;
  name: string;
  scopes: string[];
}

/** Machine-readable reason a Jira authorization cannot finish. */
export class JiraAuthorizationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "JiraAuthorizationError";
  }
}

/** Several sites came back and none was chosen; the approval and tokens are kept. */
export class JiraSiteChoiceRequired extends JiraAuthorizationError {
  constructor(
    readonly sites: JiraSite[],
    message: string,
  ) {
    super(message, "jira_site_required");
    this.name = "JiraSiteChoiceRequired";
  }
}

/**
 * Which form of `connect jira` a follow-up command should repeat. A saved
 * approval, or a `--status` run, continues with `--status` instead of asking
 * for approval again.
 */
export function jiraConnectMode(
  workingDir: string,
  team: string | undefined,
  flags: { apiToken?: boolean; status?: boolean },
): JiraConnectMode {
  if (flags.apiToken) return "api-token";
  const pending = loadPendingJiraAuthorization(workingDir, team);
  const resumable = pending && (flags.status || pending.authorized || pending.registrationOnly);
  return resumable ? "oauth-status" : "oauth";
}

/** The `connect jira` command for this team and workspace, for follow-up hints. */
export function jiraConnectCommand(
  options: Pick<JiraOAuthOptions, "team" | "workspaceFlag">,
  team = options.team,
): string {
  const teamFlag = team ? ` --team ${team}` : "";
  return `devintern worker connect jira${teamFlag}${options.workspaceFlag ?? ""}`;
}

/** The 32-byte base64url CSRF `state` the relay keys the pending authorization by. */
export function createJiraState(): string {
  return randomBytes(32).toString("base64url");
}

/** Read `code`/`state` (or `error`/`state`) from a pasted callback address. */
export function parseJiraCallback(address: string) {
  return parseOAuthCallback(address);
}

function pendingPath(workingDir: string, team: string | undefined): string {
  return join(relayConfigDir(workingDir), `jira-oauth${team ? `-${team}` : ""}.json`);
}

/** Remember an unfinished authorization (owner-only file). */
export function savePendingJiraAuthorization(
  pending: PendingJiraAuthorization,
  workingDir: string,
): void {
  const path = pendingPath(workingDir, pending.team);
  mkdirSync(dirname(path), { recursive: true });
  // Atomic: a waiting command reads this while another one rewrites it.
  writeFileAtomic(path, `${JSON.stringify(pending, null, 2)}\n`, 0o600);
}

/** The unfinished authorization, or null when none was recorded or it is unreadable. */
export function loadPendingJiraAuthorization(
  workingDir: string,
  team?: string,
): PendingJiraAuthorization | null {
  try {
    const data = JSON.parse(
      readFileSync(pendingPath(workingDir, team), "utf8"),
    ) as Partial<PendingJiraAuthorization>;
    const complete =
      data.state &&
      data.clientId &&
      data.redirectUri &&
      data.authorizeUrl &&
      data.relayUrl &&
      typeof data.expiresAt === "number";
    return complete ? (data as PendingJiraAuthorization) : null;
  } catch {
    return null;
  }
}

/** Tokens that were exchanged but not yet saved as a credential. */
export function exchangedTokensPath(workingDir: string, team: string | undefined): string {
  return join(workingDir, "credentials", `pending-jira${team ? `-${team}` : ""}.json`);
}

/** Forget this attempt's files, leaving those of a newer attempt for the same team. */
export function clearPendingJiraAuthorization(
  workingDir: string,
  pending: PendingJiraAuthorization,
): void {
  if (loadPendingJiraAuthorization(workingDir, pending.team)?.state === pending.state) {
    rmSync(pendingPath(workingDir, pending.team), { force: true });
  }
  try {
    const saved = JSON.parse(
      readFileSync(exchangedTokensPath(workingDir, pending.team), "utf8"),
    ) as { state?: unknown };
    if (saved.state === pending.state) {
      rmSync(exchangedTokensPath(workingDir, pending.team), { force: true });
    }
  } catch {
    // None saved.
  }
}

export function jiraRelayDeps(options: JiraOAuthOptions): RelayConnectDeps {
  return {
    workingDir: options.workingDir,
    relayUrl: options.relayUrl,
    fetchImpl: options.fetchImpl,
    workerId: options.workerId,
    takeover: options.takeover,
  };
}

export function currentJiraRelayUrl(options: JiraOAuthOptions): string {
  return (options.relayUrl ?? resolveRelayUrl()).replace(/\/+$/, "");
}

/** The authorize address is only trusted when it is an https URL on atlassian.com. */
function isAtlassianUrl(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    (url.hostname === "atlassian.com" || url.hostname.endsWith(".atlassian.com"))
  );
}

/** Ask the relay to start an authorization and remember it. */
export async function startJiraAuthorization(
  options: JiraOAuthOptions,
): Promise<PendingJiraAuthorization> {
  const deps = jiraRelayDeps(options);
  await ensureRelayToken(options.accessToken, deps);
  const state = createJiraState();
  const response = await connectRequest(
    options.accessToken,
    { action: "jira-oauth-start", state, team: options.team, ...workerFields(deps) },
    deps,
  );
  if (!response.ok) {
    const error = await relayResponseError(response);
    const unsupported = response.status === 400 && error.message.includes("unsupported action");
    if (unsupported || response.status === 503) {
      // A 503 can pass, so it does not prove the relay has no Jira OAuth.
      markJiraOAuthUnavailable(currentJiraRelayUrl(options), unsupported ? "no" : "unknown");
      throw new JiraAuthorizationError(JIRA_OAUTH_UNAVAILABLE, JIRA_OAUTH_UNAVAILABLE_CODE);
    }
    throw error;
  }
  const data = (await response.json()) as Record<string, unknown>;
  const { authorizeUrl, clientId, redirectUri } = data;
  const expiresAt =
    typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : data.expiresAt;
  if (
    !isAtlassianUrl(authorizeUrl) ||
    typeof clientId !== "string" ||
    typeof redirectUri !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  ) {
    throw new Error("relay returned an invalid Jira authorization");
  }
  const pending: PendingJiraAuthorization = {
    state,
    clientId,
    redirectUri,
    authorizeUrl,
    expiresAt,
    relayUrl: currentJiraRelayUrl(options),
    ...(options.team ? { team: options.team } : {}),
    ...(options.takeover ? { takeover: true } : {}),
    ...(options.site ? { site: options.site } : {}),
  };
  savePendingJiraAuthorization(pending, options.workingDir);
  return pending;
}

export type JiraAuthorizationPoll =
  | { status: "pending" }
  | { status: "authorized" }
  | { status: "denied"; error: string }
  | { status: "expired" };

/**
 * Check an authorization once. Relay trouble that can pass (network, 429,
 * 5xx) reads as still pending.
 */
export async function pollJiraAuthorization(
  pending: PendingJiraAuthorization,
  options: JiraOAuthOptions,
): Promise<JiraAuthorizationPoll> {
  if (pending.relayUrl !== currentJiraRelayUrl(options)) {
    throw new JiraAuthorizationError(
      `The pending authorization belongs to a different relay; run \`${jiraConnectCommand(options)}\` again.`,
      "relay_mismatch",
    );
  }
  let response: Response;
  try {
    response = await connectRequest(
      options.accessToken,
      { action: "jira-oauth-poll", state: pending.state },
      jiraRelayDeps(options),
    );
  } catch {
    return { status: "pending" };
  }
  if (response.status === 429 || response.status >= 500) return { status: "pending" };
  if (!response.ok) throw await relayResponseError(response);
  const data = (await response.json()) as { status?: unknown; error?: unknown };
  if (data.status === "authorized") {
    // Keep the approval: the relay hands the code to the exchange once.
    savePendingJiraAuthorization({ ...pending, authorized: true }, options.workingDir);
    return { status: "authorized" };
  }
  if (data.status === "denied") {
    return { status: "denied", error: typeof data.error === "string" ? data.error : "denied" };
  }
  return data.status === "expired" ? { status: "expired" } : { status: "pending" };
}
