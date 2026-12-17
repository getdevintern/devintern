/**
 * `devintern worker connect github`: App pairing for the workspace
 * repositories, then the GitHub sign-in that gives the worker its credential
 * (`relay/github-connect.ts`).
 */

import { explicitGitHubToken } from "@devintern/task-trackers";

import { resolveAccessToken } from "../relay/connect";
import type { ConnectOutcome, WorkspaceRelayConnectDeps } from "../relay/connect";
import { connectGitHubSignIn, hasPendingGitHubSignIn } from "../relay/github-connect";
import { loadPendingGitHubPairing } from "../relay/github-pairing";
import type { WorkspaceConfig } from "../workspace/config";
import { buildRepoCredentialEnv, buildTeamEnv, gitHubSlugFromRemote } from "../workspace/env";

/** What the command line adds to a `connect github` run. */
export interface GitHubConnectFlags {
  team?: string;
  pat: boolean;
  reauthorize: boolean;
  noWait: boolean;
  status: boolean;
}

/** Injectables of the sign-in step (tests). */
export interface GitHubSignInDeps {
  openUrl?: (url: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Whether a `GITHUB_TOKEN` is configured for everything the workspace (or the
 * selected team) does on GitHub. A repository or GitHub Issues team without
 * one still needs the sign-in.
 */
export function githubTokenConfigured(
  config: WorkspaceConfig,
  workspaceDir: string,
  team?: string,
): boolean {
  const selected = config.teams.filter((candidate) =>
    team ? candidate.name === team : candidate.tracker === "github",
  );
  const envs: Array<Record<string, string | undefined>> = selected.map((candidate) => ({
    ...process.env,
    ...buildTeamEnv(candidate, workspaceDir),
  }));
  if (!team) {
    for (const repo of config.repos) {
      if (!(repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote))) continue;
      envs.push({ ...process.env, ...buildRepoCredentialEnv(repo, workspaceDir) });
    }
  }
  if (envs.length === 0) envs.push(process.env);
  return envs.every((env) => explicitGitHubToken(env) !== undefined);
}

/**
 * Whether GitHub is only the issue tracker here: the workspace (or the selected
 * team) takes tasks from GitHub Issues and no repository is hosted on GitHub,
 * so there is nothing to pair with the App.
 */
function issuesWithoutRepositories(config: WorkspaceConfig, team?: string): boolean {
  if (config.repos.some((repo) => repo.env.GITHUB_REPO ?? gitHubSlugFromRemote(repo.remote))) {
    return false;
  }
  if (team) return config.teams.some((t) => t.name === team && t.tracker === "github");
  return config.defaults.tracker === "github" || config.teams.some((t) => t.tracker === "github");
}

/**
 * Run `connect github`.
 *
 * @param pair - The App pairing of the workspace repositories
 * @returns Process exit code; 2 when a person still has to approve the sign-in
 */
export async function runGitHubConnectWithSignIn(options: {
  flags: GitHubConnectFlags;
  config: WorkspaceConfig;
  workspaceDir: string;
  connectDeps: WorkspaceRelayConnectDeps;
  deps: GitHubSignInDeps;
  pair: (connectDeps: WorkspaceRelayConnectDeps) => Promise<number>;
}): Promise<number> {
  const { flags, config, workspaceDir, connectDeps } = options;
  const { team } = flags;
  if (team && !config.teams.some((candidate) => candidate.name === team)) {
    console.error(`❌ Unknown workspace team '${team}'.`);
    return 1;
  }
  const nothingToPair = issuesWithoutRepositories(config, team);
  // `--status` after the pairing finished is about the sign-in alone.
  const signInOnly =
    !(flags.status && loadPendingGitHubPairing(workspaceDir)) &&
    (nothingToPair || (flags.status && hasPendingGitHubSignIn(workspaceDir, team)));
  if (!signInOnly) {
    let paired = false;
    let pairingPending = false;
    const code = await options.pair({
      ...connectDeps,
      onOutcome(outcome: ConnectOutcome) {
        if (outcome.kind === "pending") pairingPending = true;
        if (outcome.kind === "connected") paired = true;
        connectDeps.onOutcome?.(outcome);
      },
    });
    if (code !== 0 || pairingPending || !paired) return code;
  }
  return connectGitHubSignIn({
    workingDir: workspaceDir,
    team,
    relayUrl: connectDeps.relayUrl,
    fetchImpl: connectDeps.fetchImpl,
    getAccessToken: connectDeps.getAccessToken ?? (() => resolveAccessToken(connectDeps)),
    workspaceFlag: connectDeps.workspaceFlag,
    pat: flags.pat,
    explicitToken: githubTokenConfigured(config, workspaceDir, team),
    reauthorize: flags.reauthorize,
    signInRequired: nothingToPair,
    noWait: flags.noWait,
    status: flags.status,
    ...options.deps,
    onOutcome: connectDeps.onOutcome,
  });
}
