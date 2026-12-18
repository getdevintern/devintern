/**
 * Finishing a Jira authorization: exchange the approval for tokens at the
 * relay, find the Atlassian site and account, save the credential, and bind the
 * site to this customer/team/worker at the relay. The dynamic webhook is
 * registered (or kept, or replaced) first, so its ids go to the relay with the
 * binding; `jira-webhook.ts` owns that step.
 */

import { mkdirSync, readFileSync, rmSync } from "fs";
import { dirname } from "path";

import {
  getJiraAccessToken,
  JiraReauthRequiredError,
  JiraTokenError,
  loadJiraOAuthCredential,
  saveJiraOAuthCredential,
} from "@devintern/task-trackers";
import type { JiraTokenSet } from "@devintern/task-trackers";

import { writeFileAtomic } from "../init/worker-init-fs";
import {
  clearPendingJiraAuthorization,
  exchangedTokensPath,
  JiraAuthorizationError,
  jiraConnectCommand,
  jiraRelayDeps,
  JiraSiteChoiceRequired,
  savePendingJiraAuthorization,
} from "./jira-oauth";
import type { JiraOAuthOptions, JiraSite, PendingJiraAuthorization } from "./jira-oauth";
import { createRelayJiraRefresh, exchangeJiraOAuthToken } from "./jira-oauth-token";
import { jiraWebhookProjectKeys } from "./jira-webhook-projects";
import { deleteJiraWebhook, syncJiraWebhook } from "./jira-webhook";
import type { JiraWebhookSync } from "./jira-webhook";
import {
  connectRequest,
  ensureRelayToken,
  refreshWorkerOwned,
  relayResponseError,
  saveRelayState,
  workerFields,
} from "./state";
import type { RelayConnectState, RelayRegistration } from "./state";

const ATLASSIAN_API = "https://api.atlassian.com";

/** What a finished connection reports. */
export interface JiraConnection {
  siteUrl: string;
  siteName: string;
  cloudId: string;
  accountId: string;
  accountName: string;
  relayUrl: string;
  /** What happened to the dynamic webhook; a failure leaves polling in charge. */
  webhook?: JiraWebhookSync;
}

function saveExchangedTokens(
  tokens: JiraTokenSet,
  pending: PendingJiraAuthorization,
  workingDir: string,
): void {
  const path = exchangedTokensPath(workingDir, pending.team);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, JSON.stringify({ state: pending.state, tokens }), 0o600);
}

/** Tokens an earlier attempt at this authorization already received. */
function loadExchangedTokens(
  pending: PendingJiraAuthorization,
  workingDir: string,
): JiraTokenSet | null {
  try {
    const data = JSON.parse(
      readFileSync(exchangedTokensPath(workingDir, pending.team), "utf8"),
    ) as { state?: unknown; tokens?: JiraTokenSet };
    return data.state === pending.state && data.tokens ? data.tokens : null;
  } catch {
    return null;
  }
}

/** Trade the approval for tokens through the relay that holds the code and the secret. */
async function exchangeApproval(
  pending: PendingJiraAuthorization,
  options: JiraOAuthOptions,
): Promise<JiraTokenSet> {
  try {
    return await exchangeJiraOAuthToken(pending, {
      accessToken: options.accessToken,
      workingDir: options.workingDir,
      fetchImpl: options.fetchImpl,
    });
  } catch (error) {
    if (!(error instanceof JiraTokenError)) throw error;
    const again = jiraConnectCommand(options, pending.team);
    // An older relay cannot exchange anything yet: keep the approval.
    if (error.code === "relay_too_old") {
      throw new JiraAuthorizationError(
        `${error.message} The approval is saved; after updating the relay, run \`${again} --status\`.`,
        "relay_too_old",
      );
    }
    // An expired DevIntern session is renewed by signing in; the approval stays.
    if (error.status === 401) {
      throw new JiraAuthorizationError(
        "The relay refused the DevIntern session. Run `devintern worker login`, then " +
          `\`${again} --status\` to finish this approval.`,
        "relay_login_required",
      );
    }
    // A spent code, an unknown attempt, or a denial never starts working;
    // relay trouble (5xx, network) can be retried by `--status`.
    if ([400, 403, 404, 409].includes(error.status)) {
      clearPendingJiraAuthorization(options.workingDir, pending);
      throw new JiraAuthorizationError(
        `${error.message}. Run \`${again}\` again.`,
        "token_exchange_failed",
      );
    }
    throw error;
  }
}

async function atlassianGet(
  path: string,
  accessToken: string,
  options: JiraOAuthOptions,
): Promise<unknown> {
  const response = await (options.fetchImpl ?? fetch)(`${ATLASSIAN_API}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`Atlassian refused ${path.split("?")[0]} (HTTP ${response.status})`);
  }
  return response.json();
}

/** The sites this token can use (`accessible-resources`). */
export async function listJiraSites(
  accessToken: string,
  options: JiraOAuthOptions,
): Promise<JiraSite[]> {
  const body = await atlassianGet("/oauth/token/accessible-resources", accessToken, options);
  if (!Array.isArray(body)) throw new Error("Atlassian returned an invalid site list");
  return body
    .map((entry) => entry as Record<string, unknown>)
    .filter((entry) => typeof entry.id === "string" && typeof entry.url === "string")
    .map((entry) => ({
      cloudId: entry.id as string,
      url: (entry.url as string).replace(/\/+$/, ""),
      name: typeof entry.name === "string" ? entry.name : (entry.url as string),
      scopes: Array.isArray(entry.scopes)
        ? entry.scopes.filter((scope): scope is string => typeof scope === "string")
        : [],
    }));
}

function normalizeSite(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
}

/** The site `--site` names (URL, host, site name or cloud id), if it is among them. */
export function matchJiraSite(sites: JiraSite[], wanted: string): JiraSite | undefined {
  const target = normalizeSite(wanted);
  return sites.find(
    (site) =>
      normalizeSite(site.url) === target ||
      normalizeSite(site.name) === target ||
      site.cloudId.toLowerCase() === target,
  );
}

/** Pick the site to connect, asking a person only when `--site` did not decide it. */
async function chooseSite(
  sites: JiraSite[],
  pending: PendingJiraAuthorization,
  options: JiraOAuthOptions,
): Promise<JiraSite> {
  const wanted = options.site ?? pending.site;
  const again = jiraConnectCommand(options, pending.team);
  if (sites.length === 0) {
    clearPendingJiraAuthorization(options.workingDir, pending);
    throw new JiraAuthorizationError(
      `The authorizing Atlassian account has no Jira Cloud site to connect. Run \`${again}\` ` +
        "again with an account that can use your site.",
      "no_jira_site",
    );
  }
  if (wanted) {
    const match = matchJiraSite(sites, wanted);
    if (match) return match;
    throw new JiraSiteChoiceRequired(
      sites,
      `--site ${wanted} is not one of the sites this account authorized: ` +
        `${sites.map((site) => site.url).join(", ")}.`,
    );
  }
  if (sites.length === 1) return sites[0]!;
  const picked = await options.pickSite?.(sites);
  if (picked) return picked;
  throw new JiraSiteChoiceRequired(
    sites,
    `This account authorized ${sites.length} Jira sites: ${sites.map((site) => site.url).join(", ")}. ` +
      `Pick one with \`${again} --status --site <url>\`.`,
  );
}

/** The Atlassian account behind the token; comments and transitions appear as it. */
async function fetchAccount(
  cloudId: string,
  accessToken: string,
  options: JiraOAuthOptions,
): Promise<{ accountId: string; accountName: string }> {
  const me = (await atlassianGet(
    `/ex/jira/${encodeURIComponent(cloudId)}/rest/api/3/myself`,
    accessToken,
    options,
  )) as { accountId?: unknown; displayName?: unknown; emailAddress?: unknown };
  if (typeof me.accountId !== "string") throw new Error("Jira did not identify the account");
  const accountName =
    typeof me.displayName === "string" && me.displayName ? me.displayName : me.accountId;
  return { accountId: me.accountId, accountName };
}

/**
 * Exchange the approval (reusing tokens an earlier attempt received, since a
 * code works once), choose the site, and store the credential.
 */
async function exchangeAndSave(
  pending: PendingJiraAuthorization,
  code: string | undefined,
  options: JiraOAuthOptions,
): Promise<void> {
  // Keep the approval so `--status` can retry after `--complete` too.
  const attempt = { ...pending, authorized: true, ...(code ? { code } : {}) };
  savePendingJiraAuthorization(attempt, options.workingDir);
  let tokens = loadExchangedTokens(pending, options.workingDir);
  if (!tokens) {
    tokens = await exchangeApproval(attempt, options);
    saveExchangedTokens(tokens, pending, options.workingDir);
  } else if (tokens.expiresAt <= Date.now()) {
    clearPendingJiraAuthorization(options.workingDir, pending);
    throw new JiraAuthorizationError(
      `The unfinished Jira authorization expired. Run \`${jiraConnectCommand(options, pending.team)}\` again.`,
      "authorization_expired",
    );
  }
  const sites = await listJiraSites(tokens.accessToken, options);
  const site = await chooseSite(sites, pending, options);
  const account = await fetchAccount(site.cloudId, tokens.accessToken, options);
  const scope = { workspaceDir: options.workingDir, team: pending.team };
  const previous = loadJiraOAuthCredential(scope);
  const keepsWebhook = previous?.webhook && previous.cloudId === site.cloudId;
  if (previous?.webhook && !keepsWebhook) {
    // Another site: its webhook is no longer ours to keep alive, so remove it while the old token lasts.
    await deleteJiraWebhook({ scope, getAccessToken: async () => previous.accessToken }).catch(
      () => {},
    );
  }
  await saveJiraOAuthCredential(
    {
      version: 1,
      ...tokens,
      scopes: tokens.scopes.length > 0 ? tokens.scopes : site.scopes,
      cloudId: site.cloudId,
      siteUrl: site.url,
      siteName: site.name,
      ...account,
      clientId: pending.clientId,
      authorizationState: pending.state,
      // A reconnect to the same site keeps its webhook, so it is not registered twice.
      ...(keepsWebhook ? { webhook: previous.webhook } : {}),
    },
    scope,
  );
  rmSync(exchangedTokensPath(options.workingDir, pending.team), { force: true });
}

/** Bind the site to this customer/team/worker at the relay. */
async function registerJiraApp(
  jiraAccessToken: string,
  cloudId: string,
  webhook: (relayUrl: string) => Promise<JiraWebhookSync>,
  options: JiraOAuthOptions,
): Promise<{ state: RelayConnectState; webhook: JiraWebhookSync }> {
  const deps = jiraRelayDeps(options);
  const { state } = await ensureRelayToken(options.accessToken, deps);
  const synced = await webhook(state.relayUrl);
  const response = await connectRequest(
    options.accessToken,
    {
      action: "register-jira-app",
      accessToken: jiraAccessToken,
      cloudId,
      webhookIds: synced.ids,
      team: options.team,
      ...workerFields(deps),
    },
    deps,
  );
  if (!response.ok) throw await relayResponseError(response);
  const data = (await response.json()) as {
    cloudId?: unknown;
    registrations?: RelayRegistration[];
  };
  if (typeof data.cloudId !== "string" || !Array.isArray(data.registrations)) {
    throw new Error("relay returned an invalid Jira app registration");
  }
  // Remember the source so this workspace's worker claims it on startup.
  const sources = (state.sources ?? []).filter(
    (entry) => !(entry.source === "jira" && (entry.team ?? "") === (options.team ?? "")),
  );
  sources.push({ source: "jira", ...(options.team ? { team: options.team } : {}) });
  const next = refreshWorkerOwned(
    { ...state, registrations: data.registrations, sources },
    data.registrations,
  );
  saveRelayState(next, options.workingDir);
  return { state: next, webhook: synced };
}

/**
 * Finish an authorization: exchange the approval (unless the credential is
 * already saved), register the site, and forget the pending record.
 *
 * @throws {JiraSiteChoiceRequired} When several sites came back and none was chosen
 */
export async function finishJiraAuthorization(
  pending: PendingJiraAuthorization,
  code: string | undefined,
  options: JiraOAuthOptions,
): Promise<JiraConnection> {
  // Keep `--takeover` and `--site` with the record, so a later `--status` retry has them.
  const takeover = options.takeover || pending.takeover;
  const site = options.site ?? pending.site;
  const record = {
    ...pending,
    ...(takeover ? { takeover } : {}),
    ...(site ? { site } : {}),
  };
  const scope = { workspaceDir: options.workingDir, team: pending.team };
  if (!pending.registrationOnly) {
    await exchangeAndSave(record, code, { ...options, site });
    savePendingJiraAuthorization(
      { ...record, authorized: undefined, code: undefined, registrationOnly: true },
      options.workingDir,
    );
  }
  const credential = loadJiraOAuthCredential(scope);
  if (!credential) {
    clearPendingJiraAuthorization(options.workingDir, pending);
    throw new JiraAuthorizationError(
      `The saved Jira credential is missing. Run \`${jiraConnectCommand(options, pending.team)}\` again.`,
      "no_credential",
    );
  }
  let jiraAccessToken: string;
  try {
    // A late retry may need a refreshed token; the relay refreshes it.
    jiraAccessToken = await getJiraAccessToken({
      ...scope,
      refreshTokens: createRelayJiraRefresh({
        accessToken: options.accessToken,
        relayUrl: pending.relayUrl,
        fetchImpl: options.fetchImpl,
      }),
    });
  } catch (error) {
    if (error instanceof JiraReauthRequiredError) {
      clearPendingJiraAuthorization(options.workingDir, pending);
    }
    throw error;
  }
  const { state, webhook } = await registerJiraApp(
    jiraAccessToken,
    credential.cloudId,
    (relayUrl) =>
      syncJiraWebhook({
        scope,
        relayUrl,
        projectKeys: jiraWebhookProjectKeys(options.workingDir, pending.team),
        getAccessToken: async () => jiraAccessToken,
        fetchImpl: options.fetchImpl,
      }),
    { ...options, takeover },
  );
  clearPendingJiraAuthorization(options.workingDir, pending);
  return {
    siteUrl: credential.siteUrl,
    siteName: credential.siteName,
    cloudId: credential.cloudId,
    accountId: credential.accountId,
    accountName: credential.accountName,
    relayUrl: state.relayUrl,
    webhook,
  };
}
