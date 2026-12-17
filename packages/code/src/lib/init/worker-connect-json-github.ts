/** What the GitHub sign-in adds to the `--json` document of `connect github`. */

import { OWNERSHIP_CONFLICT_CODE } from "../relay/connect";
import type { ConnectOutcome } from "../relay/connect";
import type { ConnectTargetJson } from "./worker-connect-json";

type PendingOutcome = Extract<ConnectOutcome, { kind: "github_authorize_pending" }>;
type CredentialOutcome = Extract<ConnectOutcome, { kind: "github_credential" }>;
type UnavailableOutcome = Extract<ConnectOutcome, { kind: "github_sign_in_unavailable" }>;

const CONFLICT_FALLBACK_WARNING =
  "Another worker serves these registrations; this worker does not receive their events.";

function conflictsWarning(doc: ConnectTargetJson): string {
  const conflict = doc.conflicts?.[0];
  if (!conflict) return CONFLICT_FALLBACK_WARNING;
  return (
    `${conflict.key} is served by another worker ("${conflict.ownerLabel}"); ` +
    "this worker does not receive its events."
  );
}

function pendingResult(
  doc: ConnectTargetJson,
  outcome: PendingOutcome,
  owned: boolean,
  workspaceSuffix: string,
): ConnectTargetJson {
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

function connectedWithConflict(
  doc: ConnectTargetJson,
  details: {
    credential?: Pick<CredentialOutcome, "credential" | "login">;
    warnings?: string[];
  } = {},
): ConnectTargetJson {
  const warning = doc.error ?? conflictsWarning(doc);
  const { error: _error, ...rest } = doc;
  const extra = (details.warnings ?? []).filter((entry) => entry !== warning);
  return {
    ...rest,
    result: "connected",
    ...(details.credential
      ? {
          credential: { kind: details.credential.credential },
          ...(details.credential.login ? { login: details.credential.login } : {}),
        }
      : {}),
    warnings: [warning, ...extra],
  };
}

function credentialResult(
  doc: ConnectTargetJson,
  outcome: CredentialOutcome,
  owned: boolean,
): ConnectTargetJson {
  if (!owned) {
    return {
      ...doc,
      credential: { kind: outcome.credential },
      ...(outcome.login ? { login: outcome.login } : {}),
    };
  }
  return connectedWithConflict(doc, { credential: outcome });
}

function unavailableResult(
  doc: ConnectTargetJson,
  outcome: UnavailableOutcome,
  owned: boolean,
  workspaceSuffix: string,
): ConnectTargetJson {
  if (!outcome.actionRequired) {
    const credential = outcome.usableCredential
      ? {
          credential: "oauth" as const,
          ...(outcome.login ? { login: outcome.login } : {}),
        }
      : undefined;
    if (owned && credential) {
      return connectedWithConflict(doc, { credential, warnings: [outcome.notice] });
    }
    return {
      ...doc,
      ...(credential
        ? {
            credential: { kind: credential.credential },
            ...(credential.login ? { login: credential.login } : {}),
          }
        : {}),
      warnings: [outcome.notice],
    };
  }
  const team = outcome.team ? ` --team ${outcome.team}` : "";
  const flag = outcome.pending ? "--status" : "--no-wait";
  const command = `devintern worker connect github${team} ${flag} --json${workspaceSuffix}`;
  const action = outcome.pending ? "finish the pending" : "start the";
  const { error: _error, ...rest } = doc;
  return {
    ...rest,
    result: "action_required",
    code: "github_oauth_unknown",
    warnings: [outcome.notice],
    nextSteps: [
      {
        id: "github_authorize",
        message:
          `The relay could not be checked; ${action} GitHub sign-in from the command, ` +
          "or set GITHUB_TOKEN in the workspace .env",
        command,
      },
      ...(owned ? (doc.nextSteps ?? []) : []),
    ],
  };
}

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
      return pendingResult(doc, outcome, owned, workspaceSuffix);
    }
    if (outcome.kind === "github_credential") {
      return credentialResult(doc, outcome, owned);
    }
    if (outcome.kind === "github_sign_in_unavailable") {
      return unavailableResult(doc, outcome, owned, workspaceSuffix);
    }
  }
  const signInFailure = owned
    ? outcomes.find(
        (outcome) => outcome.kind === "failed" && outcome.code !== OWNERSHIP_CONFLICT_CODE,
      )
    : undefined;
  return signInFailure?.kind === "failed" ? { ...doc, warnings: [signInFailure.error] } : doc;
}
