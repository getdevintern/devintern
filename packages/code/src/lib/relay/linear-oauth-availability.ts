/**
 * Whether the relay can sign in to Linear. A relay without Linear OAuth is
 * normal (not deployed, not configured, or older), so every surface asks here
 * before offering OAuth and falls back to the API key.
 */

import { resolveRelayUrl } from "./state";

export const LINEAR_OAUTH_UNAVAILABLE = "Linear sign-in isn't available on this relay yet";
/** `--json` error code for a connect that needs OAuth the relay does not have. */
export const LINEAR_OAUTH_UNAVAILABLE_CODE = "linear_oauth_unavailable";

const PROBE_TIMEOUT_MS = 3000;

const answers = new Map<string, Promise<boolean>>();

function normalize(relayUrl: string): string {
  return relayUrl.replace(/\/+$/, "");
}

async function probe(relayUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const response = await fetchImpl(`${relayUrl}/v1/capabilities`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { linearOAuth?: unknown } | null;
    return body?.linearOAuth === true;
  } catch {
    return false;
  }
}

/**
 * Ask the relay once per process whether it offers Linear OAuth. A 404 (older
 * relay), `linearOAuth: false`, a network error, and a timeout all read as no.
 *
 * @param relayUrl - Relay to ask; defaults to `WORKER_RELAY_URL` or the hosted one
 * @param options.noRelay - `--no-relay`: unavailable, without a request
 */
export function linearOAuthAvailability(
  relayUrl: string = resolveRelayUrl(),
  options: { noRelay?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  if (options.noRelay) return Promise.resolve(false);
  const url = normalize(relayUrl);
  let answer = answers.get(url);
  if (!answer) {
    answer = probe(url, options.fetchImpl ?? fetch);
    answers.set(url, answer);
  }
  return answer;
}

/** The relay refused to start an authorization: stop offering OAuth. */
export function markLinearOAuthUnavailable(relayUrl: string): void {
  answers.set(normalize(relayUrl), Promise.resolve(false));
}

/** Forget cached answers (tests). */
export function resetLinearOAuthAvailability(): void {
  answers.clear();
}
