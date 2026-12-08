/** What the doctors say about the Linear credential a source uses. */

import type { LinearAuth } from "@devintern/task-trackers";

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
