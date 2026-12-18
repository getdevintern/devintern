/**
 * The "Sign in with GitHub" part of `devintern worker connect github`, run
 * once the repositories are paired: wait for the browser, or with `--no-wait`
 * / `--status` finish it later (SSH and headless). Follows `connect jira`.
 */

import { canOpenBrowser, openBrowser } from "@devintern/auth";
import {
  GitHubReauthRequiredError,
  GitHubTokenError,
  getGitHubAccessToken,
  getGitHubIdentity,
  loadGitHubOAuthCredential,
} from "@devintern/task-trackers";

import { failureOutcome } from "./connect-worker";
import type { ConnectOutcome } from "./connect-worker";
import {
  GITHUB_OAUTH_UNAVAILABLE,
  GitHubAuthorizationError,
  clearPendingGitHubAuthorization,
  connectionFromAttempt,
  finishGitHubAuthorization,
  githubOAuthSupport,
  loadPendingGitHubAuthorization,
  pollGitHubAuthorization,
  startGitHubAuthorization,
} from "./github-oauth";
import type {
  GitHubAuthorizationPoll,
  GitHubConnection,
  GitHubOAuthOptions,
  GitHubOwnershipConflict,
  PendingGitHubAuthorization,
} from "./github-oauth";
import { createRelayGitHubRefresh } from "./github-oauth-token";

const POLL_INTERVAL_MS = 2000;
const SUPPORT_CHECK_ATTEMPTS = 3;
const SUPPORT_RETRY_DELAY_MS = 250;

/** How one run of the GitHub sign-in step behaves. */
export interface GitHubSignInOptions {
  workingDir: string;
  team?: string;
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  /** Resolves the DevIntern session token; only called when the relay is asked. */
  getAccessToken: () => Promise<string>;
  /** ` --workspace <path>` for follow-up commands, empty for the default workspace. */
  workspaceFlag?: string;
  /** `--pat`: keep the personal access token, never start a sign-in. */
  pat?: boolean;
  /** `GITHUB_TOKEN` is configured for everything this workspace does on GitHub. */
  explicitToken?: boolean;
  /** `--reauthorize`: sign in again even though a working connection is stored. */
  reauthorize?: boolean;
  /** No App pairing came before this, so a relay without sign-in connects nothing. */
  signInRequired?: boolean;
  noWait?: boolean;
  /** The App pairing before this was refused; kept with a sign-in this starts. */
  ownershipConflict?: GitHubOwnershipConflict;
  /** `--status`: finish the recorded sign-in, never start a waiting one. */
  status?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Opens the authorize address (tests); defaults to the system browser when there is one. */
  openUrl?: (url: string) => Promise<void>;
  onOutcome?: (outcome: ConnectOutcome) => void;
}

/** The `connect github` command for this team and workspace, for follow-up hints. */
export function githubConnectCommand(
  options: Pick<GitHubSignInOptions, "team" | "workspaceFlag">,
): string {
  const teamFlag = options.team ? ` --team ${options.team}` : "";
  return `devintern worker connect github${teamFlag}${options.workspaceFlag ?? ""}`;
}

function reportPat(options: GitHubSignInOptions): number {
  if (options.pat && !options.explicitToken) {
    const notice = "GitHub sign-in skipped (--pat). Set GITHUB_TOKEN in the workspace .env.";
    console.log(notice);
    options.onOutcome?.({
      kind: "github_sign_in_unavailable",
      target: "github",
      notice,
    });
    return 0;
  }
  console.log("GitHub: using the personal access token in GITHUB_TOKEN.");
  console.log(
    "   To sign in with GitHub instead, remove GITHUB_TOKEN from your environment, the workspace " +
      `.env and any repo or team env files, then run \`${githubConnectCommand(options)}\`.`,
  );
  options.onOutcome?.({ kind: "github_credential", target: "github", credential: "pat" });
  return 0;
}

/** Say whose pull requests these will be, and how to change that. */
export function describeGitHubConnection(
  connection: GitHubConnection,
  options: Pick<GitHubSignInOptions, "team" | "workspaceFlag">,
): string[] {
  const command = githubConnectCommand(options);
  return [
    connection.login
      ? `✅ Signed in with GitHub. Pull requests, comments and commits will appear as ${connection.login}.`
      : "✅ Signed in with GitHub. Your GitHub username isn't available yet; " +
        "`devintern worker doctor` shows it once GitHub answers.",
    `   To use another account, switch accounts on github.com and run \`${command} --reauthorize\`.`,
    "   To use a personal access token instead, set GITHUB_TOKEN; it takes precedence.",
  ];
}

function reportConnected(connection: GitHubConnection, options: GitHubSignInOptions): number {
  for (const line of describeGitHubConnection(connection, options)) console.log(line);
  options.onOutcome?.({
    kind: "github_credential",
    target: "github",
    credential: "oauth",
    ...(connection.login ? { login: connection.login } : {}),
  });
  return 0;
}

/**
 * A stored connection that still works, so there is nothing to sign in for.
 *
 * @returns Null when there is none or GitHub revoked it
 */
async function usableConnection(options: GitHubSignInOptions): Promise<GitHubConnection | null> {
  const scope = { workspaceDir: options.workingDir, team: options.team };
  if (!loadGitHubOAuthCredential(scope)) return null;
  try {
    await getGitHubAccessToken({
      ...scope,
      fetchImpl: options.fetchImpl,
      refreshTokens: createRelayGitHubRefresh({
        relayUrl: options.relayUrl,
        fetchImpl: options.fetchImpl,
      }),
    });
  } catch (error) {
    if (error instanceof GitHubReauthRequiredError) return null;
    // Relay or network trouble says nothing about the grant; do not replace it.
  }
  const identity = await getGitHubIdentity({ ...scope, fetchImpl: options.fetchImpl });
  return {
    ...(identity ? { login: identity.login } : {}),
    ...(options.team ? { team: options.team } : {}),
  };
}

function sleepFor(options: GitHubSignInOptions): (ms: number) => Promise<void> {
  return options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

async function checkSupport(options: GitHubSignInOptions): Promise<"yes" | "no" | "unknown"> {
  let support = await githubOAuthSupport(options.relayUrl, { fetchImpl: options.fetchImpl });
  for (let attempt = 1; attempt < SUPPORT_CHECK_ATTEMPTS && support === "unknown"; attempt++) {
    await sleepFor(options)(SUPPORT_RETRY_DELAY_MS);
    support = await githubOAuthSupport(options.relayUrl, {
      fetchImpl: options.fetchImpl,
      fresh: true,
    });
  }
  return support;
}

function unavailable(
  support: "no" | "unknown",
  options: GitHubSignInOptions,
  storedConnection: GitHubConnection | null,
): number {
  const notice =
    support === "no"
      ? `${GITHUB_OAUTH_UNAVAILABLE} (the relay is older, or not set up for it), so DevIntern ` +
        "uses a personal access token: set GITHUB_TOKEN in the workspace .env."
      : "Could not check whether this relay offers GitHub sign-in. Run " +
        `\`${githubConnectCommand(options)}\` again later, or set GITHUB_TOKEN in the workspace .env.`;
  if (support === "unknown" && !storedConnection) {
    const pending = loadPendingGitHubAuthorization(options.workingDir, options.team);
    const command = `${githubConnectCommand(options)} ${pending ? "--status" : "--no-wait"}`;
    console.log(`ℹ️  ${notice}`);
    console.log(
      pending
        ? `   Finish the pending GitHub sign-in with \`${command}\`.`
        : `   Start the GitHub sign-in with \`${command}\`.`,
    );
    options.onOutcome?.({
      kind: "github_sign_in_unavailable",
      target: "github",
      notice,
      actionRequired: true,
      ...(pending ? { pending: true } : {}),
      ...(options.team ? { team: options.team } : {}),
    });
    return 2;
  }
  if (options.signInRequired) {
    console.error(`❌ ${notice}`);
    options.onOutcome?.({
      kind: "failed",
      target: "github",
      error: notice,
      code: "github_oauth_unavailable",
    });
    return 1;
  }
  console.log(`ℹ️  ${notice}`);
  options.onOutcome?.({
    kind: "github_sign_in_unavailable",
    target: "github",
    notice,
    ...(storedConnection
      ? {
          usableCredential: true,
          ...(storedConnection.login ? { login: storedConnection.login } : {}),
        }
      : {}),
  });
  return 0;
}

function printAuthorizeInstructions(pending: PendingGitHubAuthorization): void {
  console.log(
    "Sign in with GitHub: open this URL, approve DevIntern AI, then confirm on the DevIntern page:",
  );
  console.log(`   ${pending.authorizeUrl}`);
  console.log(
    "Pull requests, comments and commits will appear as the GitHub account that approves.",
  );
}

function reportPending(
  pending: PendingGitHubAuthorization,
  options: GitHubSignInOptions,
  actionRequired: boolean,
): void {
  options.onOutcome?.({
    kind: "github_authorize_pending",
    target: "github",
    authorizeUrl: pending.authorizeUrl,
    expiresAt: pending.expiresAt,
    actionRequired,
    ...(pending.team ? { team: pending.team } : {}),
  });
}

function giveUp(
  pending: PendingGitHubAuthorization,
  options: GitHubSignInOptions,
  outcome: Extract<GitHubAuthorizationPoll, { status: "denied" | "expired" }>,
): never {
  clearPendingGitHubAuthorization(options.workingDir, pending);
  const again = `Start again with \`${githubConnectCommand(options)}\`.`;
  throw outcome.status === "denied"
    ? new GitHubAuthorizationError(
        `GitHub sign-in was denied (${outcome.error}). ${again}`,
        "authorization_denied",
      )
    : new GitHubAuthorizationError(`The GitHub sign-in expired. ${again}`, "authorization_expired");
}

async function finish(
  pending: PendingGitHubAuthorization,
  relay: GitHubOAuthOptions,
  options: GitHubSignInOptions,
): Promise<number> {
  try {
    return reportConnected(await finishGitHubAuthorization(pending, relay), options);
  } catch (error) {
    if (!(error instanceof GitHubTokenError)) throw error;
    // The code is single use: a refused exchange cannot be retried, relay trouble can.
    if (error.status === 429 || error.status >= 500) {
      throw new GitHubAuthorizationError(
        `${error.message}. The approval is saved; finish with \`${githubConnectCommand(options)} --status\`.`,
        "exchange_unavailable",
      );
    }
    clearPendingGitHubAuthorization(options.workingDir, pending);
    throw new GitHubAuthorizationError(
      `${error.message}. Start again with \`${githubConnectCommand(options)}\`.`,
      "exchange_failed",
    );
  }
}

/** Poll until the sign-in finishes here, or in a `--status` run in another terminal. */
async function waitForApproval(
  pending: PendingGitHubAuthorization,
  relay: GitHubOAuthOptions,
  options: GitHubSignInOptions,
): Promise<number> {
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const current = loadPendingGitHubAuthorization(options.workingDir, pending.team);
    if (current?.state !== pending.state) {
      const connection = current ? null : connectionFromAttempt(pending, options.workingDir);
      if (connection) return reportConnected(connection, options);
      throw new GitHubAuthorizationError(
        "Another `connect github` command ended or replaced this sign-in.",
        "authorization_superseded",
      );
    }
    if (Date.now() >= pending.expiresAt) giveUp(pending, options, { status: "expired" });
    // An approval another command recorded is that command's to exchange.
    if (!current.authorized) {
      const polled = await pollGitHubAuthorization(pending, relay);
      if (polled.status === "authorized") return finish(pending, relay, options);
      if (polled.status !== "pending") giveUp(pending, options, polled);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function checkStatus(
  pending: PendingGitHubAuthorization,
  relay: GitHubOAuthOptions,
  options: GitHubSignInOptions,
): Promise<number> {
  if (pending.authorized) return finish(pending, relay, options);
  const polled = await pollGitHubAuthorization(pending, relay);
  if (polled.status === "authorized") return finish(pending, relay, options);
  if (polled.status !== "pending") giveUp(pending, options, polled);
  if (Date.now() >= pending.expiresAt) giveUp(pending, options, { status: "expired" });
  console.log("⏳ Waiting for the GitHub sign-in.");
  printAuthorizeInstructions(pending);
  reportPending(pending, options, false);
  return 0;
}

async function startSignIn(
  relay: GitHubOAuthOptions,
  options: GitHubSignInOptions,
): Promise<number> {
  const pending = await startGitHubAuthorization(relay);
  printAuthorizeInstructions(pending);
  // `--status` checks once, so a sign-in it has to start is left for the next run too.
  if (options.noWait || options.status) {
    console.log(`Then finish with: ${githubConnectCommand(options)} --status`);
    reportPending(pending, options, true);
    return 2;
  }
  if (options.openUrl || canOpenBrowser()) {
    await (options.openUrl ?? openBrowser)(pending.authorizeUrl).catch(() => {});
  }
  console.log("Waiting for the approval on GitHub and the confirmation on the DevIntern page...");
  return waitForApproval(pending, relay, options);
}

/**
 * Make sure this workspace has a GitHub credential, signing in with GitHub
 * when the relay offers it and no `GITHUB_TOKEN` is configured.
 *
 * @returns 0 connected, nothing to do, or still pending on `--status`; 2 when
 *          a person has to approve (`--no-wait`); 1 on failure
 */
export async function connectGitHubSignIn(options: GitHubSignInOptions): Promise<number> {
  if (options.pat || options.explicitToken) return reportPat(options);
  let storedConnection: GitHubConnection | null = null;
  try {
    const pending = options.reauthorize
      ? null
      : loadPendingGitHubAuthorization(options.workingDir, options.team);
    const resuming = pending !== null && options.status;
    if (!resuming) {
      const existing = options.reauthorize ? null : await usableConnection(options);
      if (existing) return reportConnected(existing, options);
      if (options.reauthorize) storedConnection = await usableConnection(options);
      const support = await checkSupport(options);
      if (support !== "yes") return unavailable(support, options, storedConnection);
    }
    const relay: GitHubOAuthOptions = {
      accessToken: await options.getAccessToken(),
      workingDir: options.workingDir,
      team: options.team,
      relayUrl: options.relayUrl,
      fetchImpl: options.fetchImpl,
      ownershipConflict: options.ownershipConflict,
    };
    return await (resuming ? checkStatus(pending, relay, options) : startSignIn(relay, options));
  } catch (error) {
    if (error instanceof GitHubAuthorizationError && error.code === "github_oauth_unavailable") {
      return unavailable("no", options, storedConnection);
    }
    const { message } = error as Error;
    console.error(`❌ GitHub sign-in failed: ${message}`);
    if (message.startsWith("Not authenticated")) {
      // Without an App pairing before it, this is where the DevIntern sign-in is first needed.
      options.onOutcome?.({ kind: "not_signed_in", target: "github", error: message });
      return 1;
    }
    const outcome = failureOutcome("github", error);
    if (outcome.kind === "failed") {
      options.onOutcome?.({
        ...outcome,
        ...(error instanceof GitHubAuthorizationError ? { code: error.code } : {}),
      });
    }
    return 1;
  }
}
