/** `devintern worker connect github --status`: check a recorded GitHub App pairing once. */

import type { ConnectOutcome } from "./connect-worker";
import {
  clearPendingGitHubPairing,
  describeGitHubPairingFailure,
  describePairingInstructions,
  loadPendingGitHubPairing,
  pollGitHubPairing,
} from "./github-pairing";
import { reportGitHubConnection, reportPrivateOnlyConnect } from "./github-connection";
import { loadRelayState, RelayDeniedError, resolveRelayUrl } from "./state";

/** Check the pairing a previous `--no-wait` (or interrupted) run recorded, once. */
export async function connectGitHubStatus(
  deps: { onOutcome?: (outcome: ConnectOutcome) => void },
  connectOpts: {
    accessToken: string;
    workingDir: string;
    relayUrl?: string;
    fetchImpl?: typeof fetch;
    workerId?: string;
    takeover?: boolean;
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
      return reportGitHubConnection(pairing.repos, polled.state, connectOpts, deps);
    }
    if (polled.kind === "expired" || Date.now() >= pairing.expiresAt) {
      clearPendingGitHubPairing(connectOpts.workingDir);
      return fail(
        "The GitHub pairing expired. Start again with `devintern worker connect github --no-wait`.",
        "pairing_expired",
      );
    }
    if (polled.kind === "failure" && polled.code === "public_repos_only") {
      // Nothing is left to finish for private repositories.
      clearPendingGitHubPairing(connectOpts.workingDir);
      const denial = new RelayDeniedError(polled.detail, polled.code);
      return reportPrivateOnlyConnect(denial, connectOpts.workingDir, deps);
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
