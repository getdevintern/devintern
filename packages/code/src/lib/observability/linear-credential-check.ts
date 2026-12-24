/** What the doctors say about the Linear credential a source uses. */

import type { LinearAuth } from "@devintern/task-trackers";

import { loadPendingLinearAuthorization } from "../relay/linear-oauth";

/** `API key`, or the OAuth organization and access token expiry. */
export function describeLinearAuth(auth: LinearAuth): string {
  if (auth.kind === "api-key") return "API key";
  const { organizationName, expiresAt, needsReauth } = auth.credential;
  const expiry = new Date(expiresAt).toISOString();
  return needsReauth
    ? `OAuth, organization ${organizationName}, needs re-authorization (access token expiry ${expiry})`
    : `OAuth, organization ${organizationName}, access token expires ${expiry}`;
}

/**
 * The `linear_authorize` step for a connection that stopped working.
 *
 * @param flags - ` --team …` / ` --workspace …` for the command
 */
export function linearReauthorizeStep(flags = "") {
  return {
    id: "linear_authorize",
    message:
      "Authorize Linear again. The command prints a url for a workspace admin to approve and the command to finish",
    command: `devintern worker connect linear --no-wait --json${flags}`,
  };
}

/**
 * The `linear_authorize` step for a workspace with no Linear credential yet:
 * start an authorization, or finish the one already waiting for approval.
 */
export function linearAuthorizeStep(options: {
  workspaceDir: string;
  team?: string;
  /** ` --team …` and ` --workspace …` for the command. */
  flags: string;
}) {
  const pending = loadPendingLinearAuthorization(options.workspaceDir, options.team);
  const waiting = pending && (pending.code !== undefined || pending.expiresAt > Date.now());
  return {
    id: "linear_authorize",
    message: waiting
      ? "A Linear workspace admin opens the url and approves DevIntern; then run the command to finish"
      : "Connect Linear (a workspace admin approves; needs the DevIntern sign-in). The command " +
        "prints a url to approve and the --status command that finishes. Or set LINEAR_API_KEY instead",
    command: `devintern worker connect linear ${waiting ? "--status" : "--no-wait"} --json${options.flags}`,
    ...(waiting ? { url: pending.authorizeUrl } : {}),
  };
}
