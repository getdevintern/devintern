/**
 * GitHub access for the fleet's events: which credential each workspace
 * repository uses, whether events arrive through the hosted relay App, and the
 * per-repository API clients built from both.
 */

import { explicitGitHubToken, resolveGitHubAuth } from "@devintern/task-trackers";
import { followUpsUseCustomGitHubApp } from "../code-host/github/app-setup";
import { hasGitHubCredential } from "../code-host/github/auth";
import type { GitHubReviewsClient } from "../code-host/github/reviews";
import type { RelayConnectState } from "../relay/connect";
import type { WorkspaceConfig } from "./config";
import { buildFleetEventEnv, gitHubSlugFromRemote } from "./env";

/** Resolves the GitHub client for an `owner/repo` slug. */
export type FleetGitHubClientResolver = (slug: string) => GitHubReviewsClient;

/** How the workspace's GitHub events arrive; see {@link resolveFleetGitHubHosting}. */
export interface FleetGitHubHosting {
  relayState: RelayConnectState | null;
  relayUrl: string;
  usesHostedApp: boolean;
}

/**
 * The environment whose GitHub credential events in one workspace repository
 * use: the same one as the follow-up runs that push to the PR
 * ({@link buildFleetEventEnv}), so API calls read PRs with the account that
 * pushed them.
 */
export function fleetGitHubEnvForRepo(
  config: WorkspaceConfig,
  workspaceDir: string,
  slug: string,
): Record<string, string | undefined> {
  const repo = findRepoBySlug(config, slug);
  if (!repo) return { ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir };
  return buildFleetEventEnv(config, repo, workspaceDir);
}

/**
 * The configured `GITHUB_TOKEN` for events in one workspace repository;
 * undefined when it relies on a stored OAuth connection or has nothing.
 */
export function fleetGitHubTokenForRepo(
  config: WorkspaceConfig,
  workspaceDir: string,
  slug: string,
): string | undefined {
  return explicitGitHubToken(fleetGitHubEnvForRepo(config, workspaceDir, slug));
}

/** Workspace repository behind an `owner/repo` slug, matched case-insensitively. */
export function findRepoBySlug(config: WorkspaceConfig, slug: string) {
  return config.repos.find(
    (candidate) =>
      (candidate.env.GITHUB_REPO ?? gitHubSlugFromRemote(candidate.remote))?.toLowerCase() ===
      slug.toLowerCase(),
  );
}

/**
 * Whether the workspace's GitHub events arrive through the hosted relay App.
 * Relay-hosted workspaces authenticate follow-up GitHub calls `token-only`;
 * everything else stays `app-first`. Every fleet GitHub client builder calls
 * this directly so the choice never depends on which builder ran first.
 */
export async function resolveFleetGitHubHosting(workspaceDir: string): Promise<FleetGitHubHosting> {
  const { hasGitHubRelayRouting, loadRelayState } = await import("../relay/connect");
  const relayState = loadRelayState(workspaceDir);
  const relayUrl =
    process.env.WORKER_RELAY_URL?.replace(/\/+$/, "") || (relayState?.relayUrl ?? "");
  // Accept a live legacy repo registration at runtime as well as the newer
  // verified-id marker. The latter remains required when establishing a new
  // pairing, but upgrading must not disable an already-delivering relay.
  const usesHostedApp = Boolean(relayUrl && hasGitHubRelayRouting(relayState));
  return { relayState, relayUrl, usesHostedApp };
}

export function createFleetGitHubClientResolver(
  config: WorkspaceConfig,
  workspaceDir: string,
  usesHostedApp: boolean,
  Client: typeof GitHubReviewsClient,
): FleetGitHubClientResolver {
  const clients = new Map<string, { credential: string; client: GitHubReviewsClient }>();
  return (slug) => {
    const env = fleetGitHubEnvForRepo(config, workspaceDir, slug);
    // A client picks its credential once, so build a new one when the answer
    // changes: another token, or a connection added or removed since.
    const auth = resolveGitHubAuth(env);
    const credential =
      auth?.kind === "oauth" ? `oauth:${auth.scope.team ?? ""}` : `token:${auth?.token ?? ""}`;
    const cached = clients.get(slug);
    if (cached && cached.credential === credential) return cached.client;
    const token = explicitGitHubToken(env);
    // Without a configured token the client resolves the OAuth connection per request.
    const client = new Client({
      authMode: usesHostedApp ? "token-only" : "app-first",
      token,
      ...(token ? {} : { env }),
    });
    clients.set(slug, { credential, client });
    return client;
  };
}

/** Whether any workspace repository can authenticate PR follow-ups on GitHub. */
export function hasFleetGitHubCredentials(
  config: WorkspaceConfig,
  workspaceDir: string,
  slugs: string[],
  usesHostedApp: boolean,
): boolean {
  return (
    hasGitHubCredential({ ...process.env, DEVINTERN_WORKSPACE_DIR: workspaceDir }) ||
    followUpsUseCustomGitHubApp(process.env, usesHostedApp) ||
    slugs.some((slug) => hasGitHubCredential(fleetGitHubEnvForRepo(config, workspaceDir, slug)))
  );
}
