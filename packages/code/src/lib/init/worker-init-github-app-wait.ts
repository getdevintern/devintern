/**
 * The wizard's wait for the DevIntern GitHub App: after relay pairing started
 * a GitHub pairing, open (or print) the install/authorize address and check
 * the pairing until it completes, expires, or the user presses Enter to finish
 * later. Mirrors the sign-in wait, which also waits for the browser and lets
 * Enter skip.
 */

import { canOpenBrowser, openBrowser, watchStdinLines } from "@devintern/auth";

import { isPromptAbort } from "../cli/prompt-abort";
import { leftOutAsPrivate } from "../relay/github-connection";
import {
  clearPendingGitHubPairing,
  describeGitHubPairingFailure,
  isTransientPairingFailure,
  pairingNextUrl,
  pollGitHubPairing,
} from "../relay/github-pairing";
import type { GitHubPairingPoll, PendingGitHubPairing } from "../relay/github-pairing";
import { loadRelayState, verifiedGitHubRelayRepositories } from "../relay/state";
import type { RelayConnectState } from "../relay/state";
import { publicReposOnlyMessage } from "../worker/repo-access";
import type { LogFn } from "./worker-init-policy";

/**
 * `installed`: the relay verified the App for the paired repositories;
 * `partial`: the pairing completed but did not grant every paired repository;
 * `private_only`: every paired repository is private on Free for public
 * repositories (the pairing completed or was refused), so there is nothing to
 * finish;
 * anything else leaves the pairing to finish later.
 */
export type GitHubAppWaitResult =
  | "installed"
  | "partial"
  | "private_only"
  | "skipped"
  | "expired"
  | "failed";

/** A running Enter-to-skip listener. */
export interface SkipWatch {
  /** Resolves when the user asks to stop waiting. */
  skipped: Promise<void>;
  stop: () => void;
}

/** Injectable parts of the wait (tests). */
export interface GitHubAppWaitDeps {
  /** Open the address in a browser (default: the system browser, skipped over SSH). */
  openUrl?: (url: string) => Promise<void>;
  /** Start listening for Enter (default: stdin lines). */
  watchSkip?: () => SkipWatch;
  /** Check the pairing once (default: the relay pairing status). */
  poll?: (pairing: PendingGitHubPairing) => Promise<GitHubPairingPoll>;
  /** Reports paired repositories a completed pairing did not grant (the App step names them). */
  onMissingRepositories?: (repos: string[]) => void;
  /** Reports paired repositories the free tier left to polling for being private. */
  onPrivateRepositories?: (repos: string[]) => void;
  /** Which unreturned repositories are private (default: ask the relay). */
  privateRepos?: (missing: string[], pairing: PendingGitHubPairing) => Promise<string[]>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Seconds between pairing checks. */
const POLL_INTERVAL_MS = 2000;

/** Command that finishes a pairing left waiting. */
export const FINISH_GITHUB_PAIRING_COMMAND = "devintern worker connect github --status";

function defaultWatchSkip(): SkipWatch {
  let resolveSkip: () => void = () => {};
  const skipped = new Promise<void>((resolve) => {
    resolveSkip = resolve;
  });
  const stop = watchStdinLines(() => resolveSkip());
  return { skipped, stop };
}

/**
 * Wait for the GitHub App installation of a started pairing.
 *
 * @param options.guard - Turns Ctrl+C during the wait into a prompt abort
 * @returns What happened; the pairing stays recorded unless it completed or expired
 */
export async function waitForGitHubAppInstall(
  options: {
    pairing: PendingGitHubPairing;
    /** The signed-in session's access token, for the pairing checks. */
    getAccessToken: () => Promise<string>;
    workspaceDir: string;
    log: LogFn;
    guard?: <T>(work: Promise<T>) => Promise<T>;
  },
  deps: GitHubAppWaitDeps = {},
): Promise<GitHubAppWaitResult> {
  const { pairing, getAccessToken, workspaceDir, log } = options;
  const url = pairingNextUrl(pairing);
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const poll =
    deps.poll ??
    (async (pending: PendingGitHubPairing) =>
      pollGitHubPairing({
        pairing: pending,
        accessToken: await getAccessToken(),
        relayToken: loadRelayState(workspaceDir)?.relayToken,
        workingDir: workspaceDir,
        relayUrl: pending.relayUrl,
      }));

  const guard = options.guard ?? (<T>(work: Promise<T>) => work);
  const findPrivate =
    deps.privateRepos ??
    (async (missing: string[], pending: PendingGitHubPairing) =>
      leftOutAsPrivate(missing, {
        accessToken: await getAccessToken(),
        workingDir: workspaceDir,
        relayUrl: pending.relayUrl,
      }));

  const finishCompletedPairing = async (state: RelayConnectState): Promise<GitHubAppWaitResult> => {
    // A complete pairing only means the App authorization finished. Like
    // `connect github --status`, confirm the relay actually granted every
    // repository this pairing asked for before calling it installed.
    const verified = new Set(
      verifiedGitHubRelayRepositories(state).map((repository) => repository.repo),
    );
    let missing = pairing.repos.filter((repo) => !verified.has(repo.toLowerCase()));
    clearPendingGitHubPairing(workspaceDir);
    let privateRepos: string[] = [];
    if (missing.length > 0) {
      try {
        privateRepos = await guard(findPrivate(missing, pairing));
      } catch (error) {
        // Unclassified repositories are reported as not granted.
        if (isPromptAbort(error)) throw error;
      }
    }
    if (privateRepos.length > 0) {
      reportPrivate(privateRepos);
      missing = missing.filter((repo) => !privateRepos.includes(repo));
    }
    if (missing.length > 0) {
      log(`⚠️  The App installation did not grant: ${missing.join(", ")}.`);
      log("   Add them to the App installation, then run `devintern worker connect github` again.");
      deps.onMissingRepositories?.(missing);
      return "partial";
    }
    if (privateRepos.length === pairing.repos.length) return "private_only";
    log("✅ DevIntern GitHub App installed and verified.");
    return "installed";
  };

  const reportPrivate = (repos: string[]) => {
    for (const repo of repos) log(`ℹ️  ${publicReposOnlyMessage(repo)}`);
    deps.onPrivateRepositories?.(repos);
  };

  if (canOpenBrowser() || deps.openUrl) {
    try {
      await (deps.openUrl ?? openBrowser)(url);
      log(`   Opened ${url} in your browser.`);
    } catch {
      log(`   Open this address in a browser: ${url}`);
    }
  } else {
    log(`   Open this address in a browser: ${url}`);
  }
  log("⏳ Waiting for the DevIntern GitHub App installation...");
  log(
    `   Press Enter to skip and finish later: approve the App, then run \`${FINISH_GITHUB_PAIRING_COMMAND}\`.`,
  );

  const watch = (deps.watchSkip ?? defaultWatchSkip)();
  let skipped = false;
  void watch.skipped.then(() => {
    skipped = true;
  });
  let pollErrorLogged = false;
  try {
    while (!skipped && now() < pairing.expiresAt) {
      let polled: GitHubPairingPoll;
      try {
        polled = await guard(poll(pairing));
      } catch (error) {
        // Ctrl+C stops setup; a dropped connection or relay hiccup is
        // retried until the pairing expires, like an HTTP 5xx.
        if (isPromptAbort(error)) throw error;
        if (!pollErrorLogged) {
          log(`   Could not check the pairing (${(error as Error).message}); retrying...`);
          pollErrorLogged = true;
        }
        await guard(Promise.race([sleep(POLL_INTERVAL_MS), watch.skipped]));
        continue;
      }
      if (polled.kind === "complete") {
        return await finishCompletedPairing(polled.state);
      }
      if (polled.kind === "expired") break;
      if (polled.kind === "failure" && polled.code === "public_repos_only") {
        clearPendingGitHubPairing(workspaceDir);
        reportPrivate(pairing.repos);
        return "private_only";
      }
      if (polled.kind === "failure" && !isTransientPairingFailure(polled)) {
        log(`⚠️  ${describeGitHubPairingFailure(polled)}`);
        return "failed";
      }
      await guard(Promise.race([sleep(POLL_INTERVAL_MS), watch.skipped]));
    }
  } finally {
    watch.stop();
  }
  if (skipped) {
    log(
      `⏭️  Skipped. Finish later: approve the App at ${url}, then \`${FINISH_GITHUB_PAIRING_COMMAND}\`.`,
    );
    return "skipped";
  }
  clearPendingGitHubPairing(workspaceDir);
  log("⚠️  The GitHub App pairing expired. Start it again with `devintern worker connect github`.");
  return "expired";
}
