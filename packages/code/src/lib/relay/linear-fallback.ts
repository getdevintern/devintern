/** `connect linear` on a relay without Linear OAuth: use the API key, or say how to. */

import { loadLinearOAuthCredential } from "@devintern/task-trackers";

import type { ConnectOutcome } from "./connect-worker";
import {
  LINEAR_OAUTH_UNAVAILABLE,
  LINEAR_OAUTH_UNAVAILABLE_CODE,
  LINEAR_OAUTH_UNKNOWN_CODE,
  linearOAuthAvailability,
  linearOAuthSupport,
} from "./linear-oauth-availability";
import { linearConnectCommand } from "./linear-oauth";

/**
 * Whether this connect would start a Linear authorization on a relay without
 * OAuth. `--status`/`--complete` finish one that already started.
 */
export async function startsUnavailableLinearOAuth(
  target: string,
  deps: {
    linearApiKey?: boolean;
    linearStatus?: boolean;
    linearComplete?: string;
    relayUrl?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<boolean> {
  if (target !== "linear" || deps.linearApiKey || deps.linearStatus) return false;
  if (deps.linearComplete !== undefined) return false;
  return !(await linearOAuthAvailability(deps.relayUrl, { fetchImpl: deps.fetchImpl }));
}

/**
 * Registering a webhook changes the Linear workspace, so it happens on its own
 * only when the relay definitely has no OAuth and no OAuth connection is saved
 * (its events would be delivered twice).
 *
 * @returns true to continue with the `--api-key` webhook flow; false after
 *          reporting the failure (silent with `linearOAuthOnly`, whose caller
 *          handles it)
 */
export async function linearApiKeyFallback(
  env: Record<string, string | undefined>,
  deps: {
    workingDir: string;
    team?: string;
    relayUrl?: string;
    workspaceFlag?: string;
    takeover?: boolean;
    linearOAuthOnly?: boolean;
    onOutcome?: (outcome: ConnectOutcome) => void;
  },
): Promise<boolean> {
  if (deps.linearOAuthOnly) return false;
  const unknown = (await linearOAuthSupport(deps.relayUrl)) === "unknown";
  const saved = loadLinearOAuthCredential({ workspaceDir: deps.workingDir, team: deps.team });
  if (env.LINEAR_API_KEY && !unknown && !saved) {
    const notice = `${LINEAR_OAUTH_UNAVAILABLE}; registering a webhook with LINEAR_API_KEY instead.`;
    console.log(`ℹ️  ${notice}`);
    deps.onOutcome?.({ kind: "linear_api_key_fallback", target: "linear", notice });
    return true;
  }
  const command = `${linearConnectCommand(deps)} --api-key${deps.takeover ? " --takeover" : ""}`;
  const useKey = env.LINEAR_API_KEY
    ? `run \`${command}\``
    : `set LINEAR_API_KEY and run \`${command}\``;
  const problem = unknown
    ? "Could not check whether this relay offers Linear sign-in"
    : LINEAR_OAUTH_UNAVAILABLE;
  const kept = saved
    ? " A Linear OAuth connection is already saved, so no API-key webhook was registered."
    : "";
  const next =
    unknown || saved
      ? `Try again later, or ${useKey}.`
      : `${useKey.charAt(0).toUpperCase()}${useKey.slice(1)}.`;
  const error = `${problem}.${kept} ${next}`;
  console.error(`❌ ${error}`);
  deps.onOutcome?.({
    kind: "failed",
    target: "linear",
    error,
    code: unknown ? LINEAR_OAUTH_UNKNOWN_CODE : LINEAR_OAUTH_UNAVAILABLE_CODE,
  });
  return false;
}
