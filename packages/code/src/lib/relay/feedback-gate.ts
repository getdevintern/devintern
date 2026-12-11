/**
 * Per-repository relay-health gate for GitHub feedback polling.
 *
 * A healthy relay only replaces polling for repositories it can deliver events
 * for. Everything else keeps the normal poll interval.
 */

import { hasGitHubRelayRegistration, loadRelayState } from "./state";

export interface RelayFeedbackGateOptions {
  /** Whether this worker has a relay URL and token at all. */
  relayEnabled: boolean;
  workspaceDir: string;
  /** How long after the last successful relay poll it still counts as healthy. */
  healthGraceMs: number;
  /** GitHub slugs this worker serves; a factory so config reloads apply. */
  repos: () => string[];
  now?: () => number;
  log?: (line: string) => void;
}

export interface RelayFeedbackGate {
  /**
   * Whether `repo` should be polled at the normal interval. `false` means the
   * relay covers it and only the slower safety sweep is needed.
   */
  shouldPollFeedback(repo: string): boolean;
  noteRelaySuccess(): void;
}

export function createRelayFeedbackGate(options: RelayFeedbackGateOptions): RelayFeedbackGate {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.log(line));
  let lastSuccessAt = 0;
  let lastUnverified = "";

  return {
    shouldPollFeedback(repo) {
      if (
        !options.relayEnabled ||
        lastSuccessAt === 0 ||
        now() - lastSuccessAt >= options.healthGraceMs
      ) {
        return true;
      }
      // Read on every call: auto-verification and `worker connect` change the
      // registrations while the worker runs.
      const state = loadRelayState(options.workspaceDir);
      const unverified = options
        .repos()
        .filter((slug) => !hasGitHubRelayRegistration(state, slug))
        .join(", ");
      if (unverified !== lastUnverified) {
        lastUnverified = unverified;
        if (unverified) {
          log(`🔁 [relay] not verified on the relay, polling directly: ${unverified}`);
        }
      }
      return !hasGitHubRelayRegistration(state, repo);
    },
    noteRelaySuccess() {
      lastSuccessAt = now();
    },
  };
}
