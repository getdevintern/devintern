/**
 * Whether the relay offers one OAuth capability (`GET /v1/capabilities`). A
 * relay without it is normal (not deployed, not configured, or older), so every
 * surface asks here before offering OAuth and falls back to the API credential.
 */

import { resolveRelayUrl } from "./state";

/** `unknown`: the relay did not give an answer (timeout, network error, 5xx). */
export type CapabilitySupport = "yes" | "no" | "unknown";

/** Options of one capability question. */
export interface CapabilityOptions {
  /** `--no-relay`: unavailable, without a request. */
  noRelay?: boolean;
  fetchImpl?: typeof fetch;
  /** Ask the relay again instead of using a cached answer (retries). */
  fresh?: boolean;
}

export const PROBE_TIMEOUT_MS = 3000;

function normalize(relayUrl: string): string {
  return relayUrl.replace(/\/+$/, "");
}

async function probe(
  relayUrl: string,
  capability: string,
  fetchImpl: typeof fetch,
): Promise<CapabilitySupport> {
  try {
    const response = await fetchImpl(`${relayUrl}/v1/capabilities`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.status === 404) return "no";
    if (!response.ok) return "unknown";
    const body = (await response.json()) as Record<string, unknown> | null;
    return body?.[capability] === true ? "yes" : "no";
  } catch {
    return "unknown";
  }
}

/** A per-process cache of the relay's answer for one capability flag. */
export function createCapabilityProbe(capability: string) {
  const answers = new Map<string, Promise<CapabilitySupport>>();
  return {
    /**
     * Ask the relay once per process. A 404 (older relay) and a `false` flag
     * are a definite no.
     *
     * @param relayUrl - Relay to ask; defaults to `WORKER_RELAY_URL` or the hosted one
     */
    support(
      relayUrl: string = resolveRelayUrl(),
      options: CapabilityOptions = {},
    ): Promise<CapabilitySupport> {
      if (options.noRelay) return Promise.resolve("no");
      const url = normalize(relayUrl);
      if (options.fresh) answers.delete(url);
      let answer = answers.get(url);
      if (!answer) {
        answer = probe(url, capability, options.fetchImpl ?? fetch);
        answers.set(url, answer);
      }
      return answer;
    },
    /** The relay refused to start an authorization: stop offering OAuth. */
    mark(relayUrl: string, support: "no" | "unknown"): void {
      answers.set(normalize(relayUrl), Promise.resolve(support));
    },
    /** Forget cached answers (tests). */
    reset(): void {
      answers.clear();
    },
  };
}
