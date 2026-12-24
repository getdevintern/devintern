/**
 * What a finished GitHub connect tells the user. A 200 from the relay does not
 * mean every repository was accepted: under Free for public repositories the
 * private ones are left out, so what came back is compared with what was asked.
 */

import { publicReposOnlyMessage } from "../worker/repo-access";
import type { ConnectOutcome } from "./connect-worker";
import { PRIVATE_REPOSITORY_REASON, verifyGitHubReposWithSession } from "./github-pairing";
import {
  loadRelayState,
  publicReposOnlyDenial,
  RelayDeniedError,
  verifiedGitHubRelayRepositories,
} from "./state";
import type { RelayConnectState } from "./state";

interface ConnectionOptions {
  accessToken: string;
  workingDir: string;
  relayUrl?: string;
  fetchImpl?: typeof fetch;
  workerId?: string;
  takeover?: boolean;
}

interface ConnectReport {
  onOutcome?: (outcome: ConnectOutcome) => void;
  /** Called when a requested repository was not connected, so no "all verified" line follows. */
  onLeftOut?: () => void;
  /**
   * The caller connects repositories in several calls: one that connects
   * nothing because everything is private is not a failure by itself. The
   * caller decides once all calls have run.
   */
  deferPublicOnlyFailure?: boolean;
}

/**
 * Which of the repositories the pairing did not return were left out for being
 * private. A failed lookup names none, so they are reported as not granted.
 */
export async function leftOutAsPrivate(
  missing: string[],
  options: ConnectionOptions,
): Promise<string[]> {
  try {
    const result = await verifyGitHubReposWithSession({
      ...options,
      repos: missing,
      relayToken: loadRelayState(options.workingDir)?.relayToken,
    });
    if (result.kind !== "ok") return [];
    return result.unverified
      .filter((entry) => entry.reason === PRIVATE_REPOSITORY_REASON)
      .map((entry) => entry.repo);
  } catch (error) {
    return error instanceof RelayDeniedError && error.code === "public_repos_only" ? missing : [];
  }
}

/**
 * Print which requested repositories are connected and report the outcome.
 *
 * @returns 0 when every requested repository is connected or left out only
 *   because it is private on the free tier (and at least one connected)
 */
export async function reportGitHubConnection(
  requested: string[],
  state: RelayConnectState,
  options: ConnectionOptions,
  report: ConnectReport,
): Promise<number> {
  const { onOutcome } = report;
  const verified = new Set(verifiedGitHubRelayRepositories(state).map((entry) => entry.repo));
  let connected = requested.filter((repo) => verified.has(repo));
  let missing = requested.filter((repo) => !verified.has(repo));
  const privateRepos = missing.length > 0 ? await leftOutAsPrivate(missing, options) : [];
  missing = missing.filter((repo) => !privateRepos.includes(repo));
  connected = connected.filter((repo) => !privateRepos.includes(repo));

  if (connected.length > 0) {
    console.log(`✅ Connected ${connected.join(", ")} to the relay (${state.relayUrl})`);
  }
  for (const repo of privateRepos) console.log(`ℹ️  ${publicReposOnlyMessage(repo)}`);
  if (privateRepos.length > 0) report.onLeftOut?.();
  const fail = (error: string, code: string): number => {
    onOutcome?.({ kind: "failed", target: "github", code, error });
    return 1;
  };
  if (missing.length > 0) {
    const error = `The installation did not grant: ${missing.join(", ")}`;
    console.warn(`⚠️  ${error}`);
    console.warn(
      "   Add them to the App installation, then run `devintern worker connect github` again.",
    );
    return fail(error, "repositories_not_granted");
  }
  // Nothing in this batch connected: that fails only a workspace with no other public repository.
  const connectedElsewhere = [...verified].some((repo) => !privateRepos.includes(repo));
  if (connected.length === 0 && !connectedElsewhere) {
    if (report.deferPublicOnlyFailure) return 0;
    const error = publicReposOnlyDenial(privateRepos);
    console.error(`❌ ${error}`);
    return fail(error, "public_repos_only");
  }
  onOutcome?.({ kind: "connected", target: "github", repos: connected, relayUrl: state.relayUrl });
  return 0;
}

/**
 * A connect that asked only for private repositories. It is not a failure when
 * the workspace already has public ones connected (a mixed workspace re-run).
 */
export function reportPrivateOnlyConnect(
  error: RelayDeniedError,
  workingDir: string,
  { onOutcome, onLeftOut, deferPublicOnlyFailure }: ConnectReport,
): number {
  onLeftOut?.();
  const state = loadRelayState(workingDir);
  if (state && verifiedGitHubRelayRepositories(state).length > 0) {
    console.log(`ℹ️  ${error.message}`);
    onOutcome?.({ kind: "connected", target: "github", repos: [], relayUrl: state.relayUrl });
    return 0;
  }
  if (deferPublicOnlyFailure) {
    console.log(`ℹ️  ${error.message}`);
    return 0;
  }
  console.error(`❌ ${error.message}`);
  onOutcome?.({ kind: "failed", target: "github", code: error.code, error: error.message });
  return 1;
}
