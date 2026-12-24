/**
 * Resolving a Linear credential for API use in the CLI. An OAuth connection
 * refreshes through the relay, which holds the client secret; never call
 * Linear's token endpoint directly. `@devintern/task-trackers` stays policy-free
 * so devpm and pm-desktop keep their own API-key only configuration.
 */

import { resolveLinearAuth } from "@devintern/task-trackers";
import type { LinearAuth } from "@devintern/task-trackers";

import { createRelayLinearRefresh } from "../../relay/linear-oauth-token";
import type { RelayLinearRefreshOptions } from "../../relay/linear-oauth-token";

/**
 * Resolve the Linear credential a run should act with, refreshing through the
 * relay.
 *
 * @param options - Relay/session overrides (tests, or a caller hosting the relay elsewhere)
 */
export function resolveLinearAuthForApi(
  env: Record<string, string | undefined>,
  options: RelayLinearRefreshOptions = {},
): LinearAuth | null {
  return resolveLinearAuth(env, { refreshTokens: createRelayLinearRefresh(options) });
}
