/**
 * `devintern worker connect linear` with OAuth: wait for the browser, or with
 * `--no-wait` / `--status` / `--complete` finish it later (SSH and headless).
 */

import { canOpenBrowser, openBrowser } from "@devintern/auth";

import { failureOutcome } from "./connect-worker";
import type { ConnectOutcome } from "./connect-worker";
import {
  clearPendingLinearAuthorization,
  finishLinearAuthorization,
  LinearAuthorizationError,
  linearConnectCommand,
  loadPendingLinearAuthorization,
  parseLinearCallback,
  pollLinearAuthorization,
  startLinearAuthorization,
} from "./linear-oauth";
import { LINEAR_OAUTH_UNAVAILABLE_CODE } from "./linear-oauth-availability";
import { loadLinearOAuthCredential } from "@devintern/task-trackers";
import type { LinearOAuthOptions, PendingLinearAuthorization } from "./linear-oauth";

const POLL_INTERVAL_MS = 2000;

/** The `connect linear` settings among the relay connect dependencies. */
export interface LinearTargetDeps {
  /** Register a per-workspace webhook with `LINEAR_API_KEY` instead of OAuth. */
  linearApiKey?: boolean;
  /** Never fall back to the API key: the caller asks for one itself. */
  linearOAuthOnly?: boolean;
  /** `--status`: finish the recorded authorization. */
  linearStatus?: boolean;
  /** `--complete`: the pasted callback address. */
  linearComplete?: string;
  /** ` --workspace <path>` for follow-up commands, empty for the default workspace. */
  workspaceFlag?: string;
  noWait?: boolean;
  sleep?: (ms: number) => Promise<void>;
  /** Opens the authorize address (tests); defaults to the system browser when there is one. */
  openUrl?: (url: string) => Promise<void>;
  onOutcome?: (outcome: ConnectOutcome) => void;
}

function printAuthorizeInstructions(
  pending: PendingLinearAuthorization,
  options: LinearOAuthOptions,
): void {
  const command = linearConnectCommand(options, pending.team);
  console.log(
    'Open this URL, approve DevIntern in Linear, then click "Connect Linear" on the DevIntern page (a workspace admin must approve):',
  );
  console.log(`   ${pending.authorizeUrl}`);
  console.log(`If the page after approval does not load, copy its address and run:`);
  console.log(`   ${command} --complete '<address>'`);
}

function reportPending(
  pending: PendingLinearAuthorization,
  deps: LinearTargetDeps,
  actionRequired: boolean,
): void {
  deps.onOutcome?.({
    kind: "linear_pending",
    target: "linear",
    authorizeUrl: pending.authorizeUrl,
    expiresAt: pending.expiresAt,
    actionRequired,
    ...(pending.team ? { team: pending.team } : {}),
  });
}

function reportConnected(
  organizationName: string,
  relayUrl: string,
  deps: LinearTargetDeps,
): number {
  console.log(
    `✅ Connected Linear (${organizationName}) with OAuth; issue events now relay instantly.`,
  );
  console.log("   Restart a running worker so it uses this connection.");
  console.log(
    "   Registered a webhook with --api-key before? Delete it in Linear: Settings > API > Webhooks.",
  );
  deps.onOutcome?.({ kind: "connected", target: "linear", relayUrl });
  return 0;
}

async function finish(
  pending: PendingLinearAuthorization,
  code: string | undefined,
  options: LinearOAuthOptions,
  deps: LinearTargetDeps,
): Promise<number> {
  const { organizationName, relayUrl } = await finishLinearAuthorization(pending, code, options);
  return reportConnected(organizationName, relayUrl, deps);
}

function giveUp(
  pending: PendingLinearAuthorization,
  options: LinearOAuthOptions,
  outcome: { status: "denied"; error: string } | { status: "expired" },
): never {
  clearPendingLinearAuthorization(options.workingDir, pending);
  const again = `Start again with \`${linearConnectCommand(options, pending.team)}\`.`;
  throw outcome.status === "denied"
    ? new LinearAuthorizationError(
        `Linear authorization was denied (${outcome.error}). ${again}`,
        "authorization_denied",
      )
    : new LinearAuthorizationError(
        `The Linear authorization expired. ${again}`,
        "authorization_expired",
      );
}

async function startAndWait(options: LinearOAuthOptions, deps: LinearTargetDeps): Promise<number> {
  const pending = await startLinearAuthorization(options);
  printAuthorizeInstructions(pending, options);
  if (deps.noWait) {
    console.log(`Then finish with: ${linearConnectCommand(options, pending.team)} --status`);
    reportPending(pending, deps, true);
    return 2;
  }
  if (deps.openUrl || canOpenBrowser()) {
    await (deps.openUrl ?? openBrowser)(pending.authorizeUrl).catch(() => {});
  }
  console.log('Waiting for the approval in Linear and the "Connect Linear" click...');
  return waitForApproval(pending, options, deps);
}

/**
 * Where this attempt stands, since `--status` or `--complete` in another
 * terminal can move it on: `approved` means one of them holds the approval,
 * `replaced` that the attempt ended without connecting.
 */
function attemptProgress(
  pending: PendingLinearAuthorization,
  options: LinearOAuthOptions,
): "waiting" | "approved" | "replaced" | { connectedTo: string } {
  const current = loadPendingLinearAuthorization(options.workingDir, pending.team);
  if (current?.state === pending.state) {
    return current.code || current.registrationOnly ? "approved" : "waiting";
  }
  if (current) return "replaced";
  const saved = loadLinearOAuthCredential({
    workspaceDir: options.workingDir,
    team: pending.team,
  });
  return saved?.authorizationState === pending.state && !saved.needsReauth
    ? { connectedTo: saved.organizationName }
    : "replaced";
}

/** Poll until the authorization finishes here or in another command. */
async function waitForApproval(
  pending: PendingLinearAuthorization,
  options: LinearOAuthOptions,
  deps: LinearTargetDeps,
): Promise<number> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (;;) {
    const progress = attemptProgress(pending, options);
    if (typeof progress === "object") {
      return reportConnected(progress.connectedTo, pending.relayUrl, deps);
    }
    if (progress === "replaced") {
      throw new LinearAuthorizationError(
        "Another `connect linear` command ended or replaced this authorization.",
        "authorization_superseded",
      );
    }
    if (Date.now() >= pending.expiresAt) {
      if (progress === "waiting") giveUp(pending, options, { status: "expired" });
      throw new LinearAuthorizationError(
        "The approval was received but the connection did not finish.",
        "authorization_unfinished",
      );
    }
    // The relay hands the code out once; leave an approved attempt to its holder.
    if (progress === "waiting") {
      const polled = await pollLinearAuthorization(pending, options);
      if (polled.status === "authorized") return finish(pending, polled.code, options, deps);
      // Another command may have taken over while the request was in flight.
      if (polled.status !== "pending" && attemptProgress(pending, options) === "waiting") {
        giveUp(pending, options, polled);
      }
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

function requirePending(options: LinearOAuthOptions): PendingLinearAuthorization {
  const pending = loadPendingLinearAuthorization(options.workingDir, options.team);
  if (pending) return pending;
  throw new LinearAuthorizationError(
    "No pending Linear authorization. Start one with " +
      `\`${linearConnectCommand(options)} --no-wait\`.`,
    "no_pending_authorization",
  );
}

async function checkStatus(options: LinearOAuthOptions, deps: LinearTargetDeps): Promise<number> {
  const pending = requirePending(options);
  if (pending.registrationOnly || pending.code) return finish(pending, pending.code, options, deps);
  const polled = await pollLinearAuthorization(pending, options);
  if (polled.status === "authorized") return finish(pending, polled.code, options, deps);
  if (polled.status !== "pending") giveUp(pending, options, polled);
  if (Date.now() >= pending.expiresAt) giveUp(pending, options, { status: "expired" });
  console.log("⏳ Waiting for the Linear authorization.");
  printAuthorizeInstructions(pending, options);
  reportPending(pending, deps, false);
  return 0;
}

async function completeFromAddress(
  address: string,
  options: LinearOAuthOptions,
  deps: LinearTargetDeps,
): Promise<number> {
  const pending = requirePending(options);
  const callback = parseLinearCallback(address);
  if (!callback) {
    throw new LinearAuthorizationError(
      "That address has no `code` and `state`. Paste the full address of the page Linear sent you to.",
      "invalid_callback_address",
    );
  }
  if (callback.state !== pending.state) {
    throw new LinearAuthorizationError(
      "That address belongs to a different authorization attempt. Use the one from the latest URL.",
      "state_mismatch",
    );
  }
  if ("error" in callback) {
    giveUp(pending, options, { status: "denied", error: callback.error });
  }
  return finish(pending, callback.code, options, deps);
}

/** How to resume after a failure that did not use up the approval. */
function retryHint(options: LinearOAuthOptions): string | null {
  const pending = loadPendingLinearAuthorization(options.workingDir, options.team);
  if (!pending?.code && !pending?.registrationOnly) return null;
  return (
    "The approval is saved; finish with " +
    `\`${linearConnectCommand(options, pending.team)} --status\` (no new approval needed).`
  );
}

/**
 * Run the OAuth form of `connect linear`.
 *
 * @returns 0 connected (or still pending on `--status`), 2 when `--no-wait`
 *          left a step for a person, 1 on failure, or `unavailable` (nothing
 *          reported) when the relay refused to start an authorization
 */
export async function connectLinearOAuth(
  connectOptions: LinearOAuthOptions,
  deps: LinearTargetDeps,
): Promise<number | "unavailable"> {
  const options = { ...connectOptions, workspaceFlag: deps.workspaceFlag };
  try {
    if (deps.linearComplete !== undefined) {
      return await completeFromAddress(deps.linearComplete, options, deps);
    }
    return await (deps.linearStatus ? checkStatus(options, deps) : startAndWait(options, deps));
  } catch (error) {
    if (error instanceof LinearAuthorizationError && error.code === LINEAR_OAUTH_UNAVAILABLE_CODE) {
      return "unavailable";
    }
    const retry = retryHint(options);
    console.error(`❌ Linear connect failed: ${(error as Error).message}`);
    if (retry) console.error(`   ${retry}`);
    const outcome = failureOutcome("linear", error);
    if (outcome.kind === "failed") {
      deps.onOutcome?.({
        ...outcome,
        ...(retry ? { error: `${outcome.error}. ${retry}` } : {}),
        ...(error instanceof LinearAuthorizationError ? { code: error.code } : {}),
      });
    }
    return 1;
  }
}
