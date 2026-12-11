/**
 * Whether the relay can sign in to Linear. A relay without Linear OAuth is
 * normal (not deployed, not configured, or older), so every surface asks here
 * before offering OAuth and falls back to the API key.
 */

import { createCapabilityProbe } from "./capability-probe";
import type { CapabilityOptions, CapabilitySupport } from "./capability-probe";
import { resolveRelayUrl } from "./state";

export const LINEAR_OAUTH_UNAVAILABLE = "Linear sign-in isn't available on this relay yet";
/** `--json` error code for a connect that needs OAuth the relay does not have. */
export const LINEAR_OAUTH_UNAVAILABLE_CODE = "linear_oauth_unavailable";
/** `--json` error code when the relay could not be asked; retrying may work. */
export const LINEAR_OAUTH_UNKNOWN_CODE = "linear_oauth_unknown";

/** `unknown`: the relay did not give an answer (timeout, network error, 5xx). */
export type LinearOAuthSupport = CapabilitySupport;

const capability = createCapabilityProbe("linearOAuth");

/**
 * Ask the relay once per process whether it offers Linear OAuth. A 404 (older
 * relay) and `linearOAuth: false` are a definite no.
 *
 * @param relayUrl - Relay to ask; defaults to `WORKER_RELAY_URL` or the hosted one
 * @param options.noRelay - `--no-relay`: unavailable, without a request
 */
export function linearOAuthSupport(
  relayUrl: string = resolveRelayUrl(),
  options: CapabilityOptions = {},
): Promise<LinearOAuthSupport> {
  return capability.support(relayUrl, options);
}

/**
 * Whether to offer sign-in: `unknown` reads as no, for callers that change
 * nothing on the tracker.
 */
export async function linearOAuthAvailability(
  relayUrl?: string,
  options?: CapabilityOptions,
): Promise<boolean> {
  return (await linearOAuthSupport(relayUrl, options)) === "yes";
}

/** The relay refused to start an authorization: stop offering OAuth. */
export function markLinearOAuthUnavailable(relayUrl: string, support: "no" | "unknown"): void {
  capability.mark(relayUrl, support);
}

/** Forget cached answers (tests). */
export function resetLinearOAuthAvailability(): void {
  capability.reset();
}
