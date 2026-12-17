/** What the GitHub sign-in adds to the `--json` document of `connect github`. */

import { OWNERSHIP_CONFLICT_CODE } from "../relay/connect";
import type { ConnectOutcome } from "../relay/connect";
import type { ConnectTargetJson } from "./worker-connect-json";

/**
 * Add the sign-in result to the pairing's document: the pending approval, the
 * credential in use, or why sign-in was not offered.
 *
 * @param doc - What the App pairing did; a failure or a signed-out run is kept as it is
 */
export function describeGitHubSignIn(
  doc: ConnectTargetJson,
  outcomes: ConnectOutcome[],
  workspaceSuffix: string,
): ConnectTargetJson {
  // A repository another worker serves fails the pairing and still gets the sign-in.
  const owned = doc.code === OWNERSHIP_CONFLICT_CODE;
  if (doc.target !== "github" || (doc.result === "failure" && !owned)) return doc;
  if (doc.code === "not_signed_in") return doc;
  for (const outcome of outcomes) {
    if (outcome.kind === "github_authorize_pending") {
      const team = outcome.team ? ` --team ${outcome.team}` : "";
      return {
        ...doc,
        result: outcome.actionRequired ? "action_required" : "pending",
        authorization: {
          state: "pending",
          authorizeUrl: outcome.authorizeUrl,
          expiresAt: new Date(outcome.expiresAt).toISOString(),
        },
        nextSteps: [
          {
            id: "github_authorize",
            message:
              "A person opens the url, approves DevIntern AI on GitHub, then confirms on the DevIntern page. " +
              "Pull requests, comments and commits will appear as the GitHub account that approves. " +
              "Then run the command to finish",
            command: `devintern worker connect github${team} --status --json${workspaceSuffix}`,
            url: outcome.authorizeUrl,
          },
          ...(owned ? (doc.nextSteps ?? []) : []),
        ],
      };
    }
    if (outcome.kind === "github_credential") {
      return {
        ...doc,
        credential: { kind: outcome.credential },
        ...(outcome.login ? { login: outcome.login } : {}),
      };
    }
    if (outcome.kind === "github_sign_in_unavailable") {
      return { ...doc, warnings: [outcome.notice] };
    }
  }
  const signInFailure = owned
    ? outcomes.find(
        (outcome) => outcome.kind === "failed" && outcome.code !== OWNERSHIP_CONFLICT_CODE,
      )
    : undefined;
  return signInFailure?.kind === "failed" ? { ...doc, warnings: [signInFailure.error] } : doc;
}
