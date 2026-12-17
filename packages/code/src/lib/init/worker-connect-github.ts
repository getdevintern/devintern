/**
 * `devintern worker connect github`: App pairing for the workspace
 * repositories, then the GitHub sign-in that gives the worker its credential
 * (`relay/github-connect.ts`).
 */

import { explicitGitHubToken } from "@devintern/task-trackers";

import { resolveAccessToken } from "../relay/connect";
import type { ConnectOutcome, WorkspaceRelayConnectDeps } from "../relay/connect";
import { connectGitHubSignIn, hasPendingGitHubSignIn } from "../relay/github-connect";
import { polledSources } from "../observability/polled-sources";
import { loadPendingGitHubPairing } from "../relay/github-pairing";
import type { WorkspaceConfig } from "../workspace/config";
import { buildTeamEnv, gitHubSlugFromRemote } from "../workspace/env";
import { gitHubRepoRunEnvs } from "../workspace/github-run-envs";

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
 * selected team) does on GitHub, resolved from the envs its runs get, team
 * layers included. A repository run, GitHub Issues team, or `[defaults]` GitHub
 * Issues poller without one still needs the sign-in.
 */
export function githubTokenConfigured(
  config: WorkspaceConfig,
  workspaceDir: string,
  team?: string,
): boolean {
  const selected = team ? config.teams.find((candidate) => candidate.name === team) : undefined;
  const envs = gitHubRepoRunEnvs(config, workspaceDir, process.env, selected);
  // GitHub Issues teams poll with their own env; a team without a GitHub
  // repository has nothing else to read a token from.
  const polling = selected
    ? selected.tracker === "github" || envs.length === 0
      ? [selected]
      : []
    : config.teams.filter((candidate) => candidate.tracker === "github");
  for (const candidate of polling) {
    envs.push({ ...process.env, ...buildTeamEnv(candidate, workspaceDir) });
  }
  // The `[defaults]` poller reads the workspace env, never `[repos.env]`.
  if (!selected && config.teams.length === 0) {
    const sources = polledSources(config, workspaceDir, process.env);
    envs.push(...sources.filter((s) => s.tracker === "github").map((s) => s.env));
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
