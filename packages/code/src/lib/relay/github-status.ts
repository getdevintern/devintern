/** `devintern worker connect github --status`: check a recorded GitHub App pairing once. */

import type { ConnectOutcome } from "./connect-worker";
import {
  clearPendingGitHubPairing,
  describeGitHubPairingFailure,
  describePairingInstructions,
  loadPendingGitHubPairing,
  pollGitHubPairing,
} from "./github-pairing";
import { loadRelayState, resolveRelayUrl, verifiedGitHubRelayRepositories } from "./state";

/** Check the pairing a previous `--no-wait` (or interrupted) run recorded, once. */
export async function connectGitHubStatus(
  deps: { onOutcome?: (outcome: ConnectOutcome) => void },
  connectOpts: {
    accessToken: string;
    workingDir: string;
    relayUrl?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<number> {
  const fail = (error: string, code: string): number => {
    console.error(`❌ ${error}`);
    deps.onOutcome?.({ kind: "failed", target: "github", error, code });
    return 1;
  };
  const pairing = loadPendingGitHubPairing(connectOpts.workingDir);
  if (!pairing) {
    return fail(
      "No pending GitHub pairing. Start one with `devintern worker connect github --no-wait`.",
      "no_pending_pairing",
    );
  }
  try {
    const relayUrl = (connectOpts.relayUrl ?? resolveRelayUrl()).replace(/\/+$/, "");
    const polled = await pollGitHubPairing({
      pairing,
      accessToken: connectOpts.accessToken,
      relayToken: loadRelayState(connectOpts.workingDir)?.relayToken,
      workingDir: connectOpts.workingDir,
      relayUrl,
      fetchImpl: connectOpts.fetchImpl,
    });
    if (polled.kind === "complete") {
      clearPendingGitHubPairing(connectOpts.workingDir);
      const verified = new Set(
        verifiedGitHubRelayRepositories(polled.state).map((repository) => repository.repo),
      );
      const connected = pairing.repos.filter((repo) => verified.has(repo));
      const missing = pairing.repos.filter((repo) => !verified.has(repo));
      if (missing.length > 0) {
        return fail(
          `The installation did not grant: ${missing.join(", ")}. Add them to the App installation, then run \`devintern worker connect github\` again.`,
          "repositories_not_granted",
        );
      }
      console.log(`✅ Connected ${connected.join(", ")} to the relay.`);
      deps.onOutcome?.({
        kind: "connected",
        target: "github",
        repos: connected,
        relayUrl: polled.state.relayUrl,
      });
      return 0;
    }
    if (polled.kind === "expired" || Date.now() >= pairing.expiresAt) {
      clearPendingGitHubPairing(connectOpts.workingDir);
      return fail(
        "The GitHub pairing expired. Start again with `devintern worker connect github --no-wait`.",
        "pairing_expired",
      );
    }
    if (polled.kind === "failure") {
      return fail(describeGitHubPairingFailure(polled), polled.code);
    }
    console.log("⏳ Waiting for the GitHub App authorization.");
    for (const line of describePairingInstructions(pairing)) console.log(line);
    if (!pairing.authorizeUrl) {
      console.log(
        "   If GitHub showed the App's settings page instead of an install, saving there won't finish pairing.",
      );
    }
    console.log("   Re-run `devintern worker connect github` to verify without a browser.");
    deps.onOutcome?.({ kind: "pending", target: "github", pairing });
    return 0;
  } catch (error) {
    return fail((error as Error).message, "relay_error");
  }
}
