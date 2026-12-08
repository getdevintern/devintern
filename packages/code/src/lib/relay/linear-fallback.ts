/** `connect linear` on a relay without Linear OAuth: use the API key, or say how to. */

import type { ConnectOutcome } from "./connect-worker";
import {
  LINEAR_OAUTH_UNAVAILABLE,
  LINEAR_OAUTH_UNAVAILABLE_CODE,
  linearOAuthAvailability,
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
 * @returns true to continue with the `--api-key` webhook flow; false after
 *          reporting the failure, when there is no key (silent with
 *          `linearOAuthOnly`, whose caller handles it)
 */
export function linearApiKeyFallback(
  env: Record<string, string | undefined>,
  deps: {
    workingDir: string;
    team?: string;
    workspaceFlag?: string;
    takeover?: boolean;
    linearOAuthOnly?: boolean;
    onOutcome?: (outcome: ConnectOutcome) => void;
  },
): boolean {
  if (deps.linearOAuthOnly) return false;
  if (env.LINEAR_API_KEY) {
    const notice = `${LINEAR_OAUTH_UNAVAILABLE}; registering a webhook with LINEAR_API_KEY instead.`;
    console.log(`ℹ️  ${notice}`);
    deps.onOutcome?.({ kind: "linear_api_key_fallback", target: "linear", notice });
    return true;
  }
  const command = linearConnectCommand(deps);
  const error =
    `${LINEAR_OAUTH_UNAVAILABLE}. Set LINEAR_API_KEY and run ` +
    `\`${command} --api-key${deps.takeover ? " --takeover" : ""}\`.`;
  console.error(`❌ ${error}`);
  deps.onOutcome?.({
    kind: "failed",
    target: "linear",
    error,
    code: LINEAR_OAUTH_UNAVAILABLE_CODE,
  });
  return false;
}
