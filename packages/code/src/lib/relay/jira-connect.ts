/**
 * `devintern worker connect jira` with OAuth: wait for the browser, or with
 * `--no-wait` / `--status` / `--complete` finish it later (SSH and headless).
 * `--disconnect` removes the connection (`jira-disconnect.ts`).
 */

import { createInterface } from "readline/promises";

import { canOpenBrowser, openBrowser } from "@devintern/auth";
import { loadJiraOAuthCredential } from "@devintern/task-trackers";

import { failureOutcome } from "./connect-worker";
import type { ConnectOutcome } from "./connect-worker";
import {
  clearPendingJiraAuthorization,
  JiraAuthorizationError,
  jiraConnectCommand,
  JiraSiteChoiceRequired,
  loadPendingJiraAuthorization,
  parseJiraCallback,
  pollJiraAuthorization,
  startJiraAuthorization,
} from "./jira-oauth";
import type { JiraOAuthOptions, JiraSite, PendingJiraAuthorization } from "./jira-oauth";
import { finishJiraAuthorization } from "./jira-oauth-finish";
import type { JiraConnection } from "./jira-oauth-finish";
import { JIRA_OAUTH_UNAVAILABLE_CODE } from "./jira-oauth-availability";

const POLL_INTERVAL_MS = 2000;

/** The `connect jira` settings among the relay connect dependencies. */
export interface JiraTargetDeps {
  /** Use today's ingest-URL flow with manual admin steps instead of OAuth. */
  jiraApiToken?: boolean;
  /** `--status`: finish the recorded authorization. */
  jiraStatus?: boolean;
  /** `--complete`: the pasted callback address. */
  jiraComplete?: string;
  /** `worker init` already chose OAuth: an unavailable relay is a failure, not a token flow. */
  jiraOAuthOnly?: boolean;
  /** `--site`: the Atlassian site to connect when the account has several. */
  jiraSite?: string;
  /** `--disconnect`: drop the relay route and delete the stored credential. */
  jiraDisconnect?: boolean;
  /** A person can answer a site question (a terminal, not `--json`). */
  jiraInteractive?: boolean;
  /** Asks which site to connect (tests); defaults to a terminal prompt. */
  jiraPickSite?: (sites: JiraSite[]) => Promise<JiraSite | undefined>;
  /** ` --workspace <path>` for follow-up commands, empty for the default workspace. */
  workspaceFlag?: string;
  noWait?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Opens the authorize address (tests); defaults to the system browser when there is one. */
  openUrl?: (url: string) => Promise<void>;
  onOutcome?: (outcome: ConnectOutcome) => void;
}

/** Ask on the terminal which of several sites to connect. */
async function promptForSite(sites: JiraSite[]): Promise<JiraSite | undefined> {
  console.log("This Atlassian account authorized several Jira sites:");
  sites.forEach((site, index) => console.log(`   ${index + 1}. ${site.name} (${site.url})`));
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(`Connect which site? [1-${sites.length}] `)).trim();
    return sites[Number(answer) - 1] ?? sites.find((site) => site.url === answer);
  } finally {
    rl.close();
  }
}

function printAuthorizeInstructions(
  pending: PendingJiraAuthorization,
  options: JiraOAuthOptions,
): void {
  const command = jiraConnectCommand(options, pending.team);
  console.log(
    'Open this URL, approve DevIntern in Atlassian, then confirm on the DevIntern page ("Connect Jira"):',
  );
  console.log(`   ${pending.authorizeUrl}`);
  console.log("Comments and transitions will appear as the Atlassian account that approves it;");
  console.log("   use a dedicated bot account for a clear audit trail.");
  console.log(`If the page after approval does not load, copy its address and run:`);
  console.log(`   ${command} --complete '<address>'`);
}

function reportPending(
  pending: PendingJiraAuthorization,
  deps: JiraTargetDeps,
  actionRequired: boolean,
): void {
  deps.onOutcome?.({
    kind: "jira_pending",
    target: "jira",
    authorizeUrl: pending.authorizeUrl,
    expiresAt: pending.expiresAt,
    actionRequired,
    ...(pending.team ? { team: pending.team } : {}),
  });
}

function printWebhook({ webhook }: JiraConnection): void {
  if (!webhook) return;
  if (webhook.status === "failed") {
    console.log(`⚠️  Jira webhook not registered; the worker keeps polling: ${webhook.error}`);
    console.log("   Fix the cause and run `devintern worker connect jira` again.");
    return;
  }
  const expiry = webhook.expiresAt
    ? ` (valid until ${new Date(webhook.expiresAt).toISOString()})`
    : "";
  const verb = { registered: "registered", replaced: "replaced", unchanged: "already in place" };
  console.log(`🔔 Jira webhook ${verb[webhook.status]}${expiry}; the worker refreshes it daily.`);
}

function reportConnected(connection: JiraConnection, deps: JiraTargetDeps): number {
  console.log(
    `✅ Connected Jira (${connection.siteName}, ${connection.siteUrl}) with OAuth as ${connection.accountName}.`,
  );
  console.log(
    `   Comments, transitions and other actions appear as ${connection.accountName}; ` +
      "a dedicated bot account is recommended.",
  );
  printWebhook(connection);
  console.log("   Restart a running worker so it uses this connection.");
  console.log(
    "   Set up an ingest-URL webhook with --api-token before? Delete it in Jira: " +
      "Settings > System > WebHooks.",
  );
  deps.onOutcome?.({
    kind: "connected",
    target: "jira",
    relayUrl: connection.relayUrl,
    jira: {
      credentialKind: "oauth",
      siteUrl: connection.siteUrl,
      siteName: connection.siteName,
      cloudId: connection.cloudId,
      accountId: connection.accountId,
      accountName: connection.accountName,
      ...(connection.webhook
        ? {
            webhook: {
              status: connection.webhook.status,
              ...(connection.webhook.expiresAt
                ? { expiresAt: new Date(connection.webhook.expiresAt).toISOString() }
                : {}),
              ...(connection.webhook.error ? { error: connection.webhook.error } : {}),
            },
          }
        : {}),
    },
  });
  return 0;
}

async function finish(
  pending: PendingJiraAuthorization,
  code: string | undefined,
  options: JiraOAuthOptions,
  deps: JiraTargetDeps,
): Promise<number> {
  try {
    return reportConnected(await finishJiraAuthorization(pending, code, options), deps);
  } catch (error) {
    if (!(error instanceof JiraSiteChoiceRequired)) throw error;
    return reportSiteChoice(error, pending, deps);
  }
}

/** Several sites and no choice: list them and exit 2 so a person (or agent) picks with `--site`. */
function reportSiteChoice(
  error: JiraSiteChoiceRequired,
  pending: PendingJiraAuthorization,
  deps: JiraTargetDeps,
): number {
  console.error(`❌ ${error.message}`);
  console.error("   The approval is saved; no new approval is needed.");
  deps.onOutcome?.({
    kind: "jira_site",
    target: "jira",
    sites: error.sites.map(({ url, name, cloudId }) => ({ url, name, cloudId })),
    ...(pending.team ? { team: pending.team } : {}),
  });
  return 2;
}

function giveUp(
  pending: PendingJiraAuthorization,
  options: JiraOAuthOptions,
  outcome: { status: "denied"; error: string } | { status: "expired" },
): never {
  clearPendingJiraAuthorization(options.workingDir, pending);
  const again = `Start again with \`${jiraConnectCommand(options, pending.team)}\`.`;
  throw outcome.status === "denied"
    ? new JiraAuthorizationError(
        `Jira authorization was denied (${outcome.error}). ${again}`,
        "authorization_denied",
      )
    : new JiraAuthorizationError(
        `The Jira authorization expired. ${again}`,
        "authorization_expired",
      );
}

async function startAndWait(options: JiraOAuthOptions, deps: JiraTargetDeps): Promise<number> {
  const pending = await startJiraAuthorization(options);
  printAuthorizeInstructions(pending, options);
  if (deps.noWait) {
    console.log(`Then finish with: ${jiraConnectCommand(options, pending.team)} --status`);
    reportPending(pending, deps, true);
    return 2;
  }
  if (deps.openUrl || canOpenBrowser()) {
    await (deps.openUrl ?? openBrowser)(pending.authorizeUrl).catch(() => {});
  }
  console.log('Waiting for the approval in Atlassian and the "Connect Jira" confirmation...');
  return waitForApproval(pending, options, deps);
}

/**
 * Where this attempt stands, since `--status` or `--complete` in another
 * terminal can move it on: `approved` means one of them holds the approval,
 * `replaced` that the attempt ended without connecting.
 */
function attemptProgress(
  pending: PendingJiraAuthorization,
  options: JiraOAuthOptions,
): "waiting" | "approved" | "replaced" | { connectedTo: JiraConnection } {
  const current = loadPendingJiraAuthorization(options.workingDir, pending.team);
  if (current?.state === pending.state) {
    return current.authorized || current.registrationOnly ? "approved" : "waiting";
  }
  if (current) return "replaced";
  const saved = loadJiraOAuthCredential({ workspaceDir: options.workingDir, team: pending.team });
  if (saved?.authorizationState !== pending.state || saved.needsReauth) return "replaced";
  return {
    connectedTo: {
      siteUrl: saved.siteUrl,
      siteName: saved.siteName,
      cloudId: saved.cloudId,
      accountId: saved.accountId,
      accountName: saved.accountName,
      relayUrl: pending.relayUrl,
    },
  };
}

/** Poll until the authorization finishes here or in another command. */
async function waitForApproval(
  pending: PendingJiraAuthorization,
  options: JiraOAuthOptions,
  deps: JiraTargetDeps,
): Promise<number> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const progress = attemptProgress(pending, options);
    if (typeof progress === "object") return reportConnected(progress.connectedTo, deps);
    if (progress === "replaced") {
      throw new JiraAuthorizationError(
        "Another `connect jira` command ended or replaced this authorization.",
        "authorization_superseded",
      );
    }
    if (Date.now() >= pending.expiresAt) {
      if (progress === "waiting") giveUp(pending, options, { status: "expired" });
      throw new JiraAuthorizationError(
        "The approval was received but the connection did not finish.",
        "authorization_unfinished",
      );
    }
    // The relay hands the code to one exchange; leave an approved attempt to its holder.
    if (progress === "waiting") {
      const polled = await pollJiraAuthorization(pending, options);
      if (polled.status === "authorized") return finish(pending, undefined, options, deps);
      // Another command may have taken over while the request was in flight.
      if (polled.status !== "pending" && attemptProgress(pending, options) === "waiting") {
        giveUp(pending, options, polled);
      }
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

function requirePending(options: JiraOAuthOptions): PendingJiraAuthorization {
  const pending = loadPendingJiraAuthorization(options.workingDir, options.team);
  if (pending) return pending;
  throw new JiraAuthorizationError(
    "No pending Jira authorization. Start one with " +
      `\`${jiraConnectCommand(options)} --no-wait\`.`,
    "no_pending_authorization",
  );
}

async function checkStatus(options: JiraOAuthOptions, deps: JiraTargetDeps): Promise<number> {
  const pending = requirePending(options);
  if (pending.registrationOnly || pending.authorized) {
    return finish(pending, pending.code, options, deps);
  }
  const polled = await pollJiraAuthorization(pending, options);
  if (polled.status === "authorized") return finish(pending, undefined, options, deps);
  if (polled.status !== "pending") giveUp(pending, options, polled);
  if (Date.now() >= pending.expiresAt) giveUp(pending, options, { status: "expired" });
  console.log("⏳ Waiting for the Jira authorization.");
  printAuthorizeInstructions(pending, options);
  reportPending(pending, deps, false);
  return 0;
}

async function completeFromAddress(
  address: string,
  options: JiraOAuthOptions,
  deps: JiraTargetDeps,
): Promise<number> {
  const pending = requirePending(options);
  const callback = parseJiraCallback(address);
  if (!callback) {
    throw new JiraAuthorizationError(
      "That address has no `code` and `state`. Paste the full address of the page Atlassian sent you to.",
      "invalid_callback_address",
    );
  }
  if (callback.state !== pending.state) {
    throw new JiraAuthorizationError(
      "That address belongs to a different authorization attempt. Use the one from the latest URL.",
      "state_mismatch",
    );
  }
  if ("error" in callback) giveUp(pending, options, { status: "denied", error: callback.error });
  return finish(pending, callback.code, options, deps);
}

/** How to resume after a failure that did not use up the approval. */
function retryHint(options: JiraOAuthOptions): string | null {
  const pending = loadPendingJiraAuthorization(options.workingDir, options.team);
  if (!pending?.authorized && !pending?.registrationOnly) return null;
  return (
    "The approval is saved; finish with " +
    `\`${jiraConnectCommand(options, pending.team)} --status\` (no new approval needed).`
  );
}

/**
 * Run the OAuth form of `connect jira`.
 *
 * @returns 0 connected (or still pending on `--status`), 2 when a step is left
 *          for a person (`--no-wait`, or a site to choose), 1 on failure, or
 *          `unavailable` (nothing reported) when the relay refused to start one
 */
export async function connectJiraOAuth(
  connectOptions: JiraOAuthOptions,
  deps: JiraTargetDeps,
): Promise<number | "unavailable"> {
  const options: JiraOAuthOptions = {
    ...connectOptions,
    workspaceFlag: deps.workspaceFlag,
    site: deps.jiraSite,
    pickSite: deps.jiraPickSite ?? (deps.jiraInteractive ? promptForSite : undefined),
  };
  try {
    if (deps.jiraComplete !== undefined) {
      return await completeFromAddress(deps.jiraComplete, options, deps);
    }
    return await (deps.jiraStatus ? checkStatus(options, deps) : startAndWait(options, deps));
  } catch (error) {
    if (error instanceof JiraAuthorizationError && error.code === JIRA_OAUTH_UNAVAILABLE_CODE) {
      return "unavailable";
    }
    const retry = retryHint(options);
    console.error(`❌ Jira connect failed: ${(error as Error).message}`);
    if (retry) console.error(`   ${retry}`);
    const outcome = failureOutcome("jira", error);
    if (outcome.kind === "failed") {
      deps.onOutcome?.({
        ...outcome,
        ...(retry ? { error: `${outcome.error}. ${retry}` } : {}),
        ...(error instanceof JiraAuthorizationError ? { code: error.code } : {}),
      });
    }
    return 1;
  }
}
