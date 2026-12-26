/**
 * The wizard's GitHub relay pairing: one repository at a time, each pairing
 * waiting for its App install before the next one starts.
 */

import { hasGitHubRelayRegistration, loadRelayState } from "../relay/connect";
import type { connectRelayTarget, PendingGitHubPairing } from "../relay/connect";
import type { GitHubAppWaitResult } from "./worker-init-github-app-wait";
import type { LogFn } from "./worker-init-policy";

export interface GitHubPairingHooks {
  /** A GitHub pairing waits for the App install; resolve how the wait ended. */
  onGitHubPairing?: (
    pairing: PendingGitHubPairing,
    getAccessToken: () => Promise<string>,
  ) => Promise<GitHubAppWaitResult | undefined>;
  /** The free tier left a repository to polling. */
  onLeftOut?: (repo: string) => void;
}

/** @returns One entry per attempted repository: whether it connected */
export async function pairGitHubRepos(
  repos: string[],
  options: {
    workspaceDir: string;
    getAccessToken: () => Promise<string>;
    log: LogFn;
    runConnect: typeof connectRelayTarget;
    hooks: GitHubPairingHooks;
  },
): Promise<boolean[]> {
  const { workspaceDir, getAccessToken, log, runConnect, hooks } = options;
  const deps = { workingDir: workspaceDir, getAccessToken };
  const results: boolean[] = [];
  let leftOut = false;
  for (const [index, repo] of repos.entries()) {
    const leaveOut = () => {
      leftOut = true;
      hooks.onLeftOut?.(repo);
    };
    // Start the pairing without the connect command's own wait, so the
    // wizard's wait (with Enter to skip) takes over.
    let pairing: PendingGitHubPairing | undefined;
    const ok =
      (await runConnect("github", {
        ...deps,
        repo,
        noWait: true,
        deferPublicOnlyFailure: true,
        onLeftOut: leaveOut,
        onOutcome: (outcome) => {
          if (outcome.kind === "pending") pairing = outcome.pairing;
        },
      })) === 0;
    if (pairing) {
      const pending: PendingGitHubPairing = pairing;
      const waited =
        ok && hooks.onGitHubPairing
          ? await hooks.onGitHubPairing(pending, getAccessToken)
          : undefined;
      // Nothing is left to finish for a private repository; pair the next one.
      if (waited === "private_only") {
        leftOut = true;
        continue;
      }
      const installed = waited === "installed";
      results.push(installed);
      const rest = repos.slice(index + 1);
      if (!installed && rest.length > 0) {
        // Only one pairing can wait at a time (`connect github --status`
        // finishes the recorded one), so do not start, or wait for, the rest.
        log(
          `   Not pairing ${rest.join(", ")} yet: finish ${repo} first, then run ` +
            "`devintern worker connect github`.",
        );
        results.push(false);
        break;
      }
    } else {
      results.push(ok);
    }
  }
  // Private repositories fail the step only when no repository connected.
  if (leftOut && !hasGitHubRelayRegistration(loadRelayState(workspaceDir))) {
    results.push(false);
  }
  return results;
}
