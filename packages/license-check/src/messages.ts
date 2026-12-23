/** Wording of the Worker Pilot and denied-automation messages. */

/** The Worker Pilot sign-in and license docs (docs/code/worker.md). */
export const WORKER_PILOT_DOCS_URL =
  "https://devintern.com/docs/code/worker#worker-pilot-and-licenses";

/**
 * What a worker with no `LICENSE_KEY` and no session needs: sign in to start
 * the Worker Pilot (the interactive form, which asks for the method), or set
 * an existing license key instead. The worker start path, `worker doctor`,
 * and `worker service` all show this text.
 *
 * @param loginCommand - Sign-in command (may include `--workspace <path>`).
 * @returns The message, ending with the docs link.
 */
export function workerPilotSignInMessage(loginCommand: string = "devintern worker login"): string {
  return (
    `Sign in to start your free 14-day Worker Pilot: \`${loginCommand}\` (no card required). ` +
    "Already have a Solo, Team, or Business license? Set LICENSE_KEY in the workspace .env instead. " +
    "Public repositories run free after the Pilot. " +
    `See ${WORKER_PILOT_DOCS_URL}`
  );
}

/**
 * A signed-in account with no automation license and no Worker Pilot left.
 * The result is marked `retryable`, so the worker service keeps treating it
 * as before (a retryable denial).
 */
export function workerPilotOverMessage(): string {
  return (
    "Your free Worker Pilot is over and this account has no automation license. " +
    "Set LICENSE_KEY in the workspace .env to a Solo, Team, or Business license key from " +
    `https://devintern.com/account (buy one at https://devintern.com/pricing). See ${WORKER_PILOT_DOCS_URL}`
  );
}

/**
 * A signed-in session the license server refused (HTTP 401): an expired or
 * revoked token. Signing in again fixes it, so this does not claim the Pilot
 * ended. The result is marked `retryable`, so the worker service keeps
 * retrying, as before, whatever the quoted reason says.
 */
export function sessionRejectedMessage(loginCommand: string, reason: string | undefined): string {
  return (
    `The license server rejected your session${reason ? ` (${reason})` : ""}. ` +
    `Sign in again: \`${loginCommand}\`. ` +
    "Or set LICENSE_KEY in the workspace .env to a Solo, Team, or Business license key. " +
    `See ${WORKER_PILOT_DOCS_URL}`
  );
}

/** A signed-in account with no automation license and no Pilot granted, for a reason we can't map. */
export function noPilotGrantedMessage(reason: string | undefined): string {
  return (
    `This account has no automation license, and the license server did not grant a Worker Pilot${reason ? ` (${reason})` : ""}. ` +
    "Set LICENSE_KEY in the workspace .env to a Solo, Team, or Business license key from " +
    `https://devintern.com/account (buy one at https://devintern.com/pricing). See ${WORKER_PILOT_DOCS_URL}`
  );
}

/** Whether a server `reason` says the Worker Pilot ended or was already used. */
export function isPilotOverReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /\b(trial|pilot)\b/i.test(reason) && /\b(ended|expired|over|used)\b/i.test(reason);
}
