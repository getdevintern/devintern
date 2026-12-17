/**
 * `devintern worker connect github`: App pairing for the workspace
 * repositories, then the GitHub sign-in that gives the worker its credential
 * (`relay/github-connect.ts`).
 */

import { explicitGitHubToken } from "@devintern/task-trackers";

import { hasGitHubAppCredentials } from "../code-host/github/app-setup";
import {
  OWNERSHIP_CONFLICT_CODE,
  RelayOwnershipConflictError,
  resolveAccessToken,
} from "../relay/connect";
import type { ConnectOutcome, WorkspaceRelayConnectDeps } from "../relay/connect";
import { failureOutcome } from "../relay/connect-worker";
import { connectGitHubSignIn } from "../relay/github-connect";
import {
  clearPendingGitHubOwnershipConflict,
  loadPendingGitHubAuthorization,
} from "../relay/github-oauth";
import type { GitHubOwnershipConflict } from "../relay/github-oauth";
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

/** The environments the workspace's GitHub runs (and pollers) resolve a credential from. */
function githubCredentialEnvs(
  config: WorkspaceConfig,
  workspaceDir: string,
  team?: string,
): Record<string, string | undefined>[] {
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
  return envs;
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
  return githubCredentialEnvs(config, workspaceDir, team).every(
    (env) => explicitGitHubToken(env) !== undefined,
  );
}

/** Whether a customer-owned GitHub App credentials every GitHub run of this workspace. */
function githubAppConfigured(
  config: WorkspaceConfig,
  workspaceDir: string,
  team?: string,
): boolean {
  return githubCredentialEnvs(config, workspaceDir, team).every((env) =>
    hasGitHubAppCredentials(env),
  );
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

/** What the App pairing left for the sign-in step. */
type PairingResult =
  | { kind: "stop"; code: number }
  | { kind: "paired" }
  | { kind: "owned"; conflict: GitHubOwnershipConflict };

/**
 * Run the App pairing and decide whether the sign-in follows. Repositories
 * another worker serves do not hold it up: the sign-in is this workspace's own
 * credential and needs no events. Any other failure does.
 */
async function runPairing(
  connectDeps: WorkspaceRelayConnectDeps,
  pair: (connectDeps: WorkspaceRelayConnectDeps) => Promise<number>,
): Promise<PairingResult> {
  const outcomes: ConnectOutcome[] = [];
  const code = await pair({
    ...connectDeps,
    onOutcome(outcome: ConnectOutcome) {
      outcomes.push(outcome);
      connectDeps.onOutcome?.(outcome);
    },
  });
  const failures = outcomes.filter(
    (outcome) => outcome.kind === "failed" || outcome.kind === "not_signed_in",
  );
  const owned = failures.filter(
    (outcome) => outcome.kind === "failed" && outcome.code === OWNERSHIP_CONFLICT_CODE,
  );
  const [first] = owned;
  if (first?.kind === "failed" && owned.length === failures.length) {
    return { kind: "owned", conflict: { error: first.error, conflicts: first.conflicts ?? [] } };
  }
  const pending = outcomes.some((outcome) => outcome.kind === "pending");
  const paired = outcomes.some((outcome) => outcome.kind === "connected");
  return code !== 0 || pending || !paired ? { kind: "stop", code } : { kind: "paired" };
}

/**
 * Run `connect github`.
 *
 * @param pair - The App pairing of the workspace repositories
 * @returns Process exit code; 2 when a person still has to approve the sign-in
 *          or the relay could not be checked; 1 on failure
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
  const pendingSignIn = loadPendingGitHubAuthorization(workspaceDir, team);
  // `--status` after the pairing finished is about the sign-in alone.
  const signInOnly =
    !(flags.status && loadPendingGitHubPairing(workspaceDir)) &&
    (nothingToPair || (flags.status && pendingSignIn !== null));
  let conflict: GitHubOwnershipConflict | undefined;
  if (signInOnly) {
    // The pairing is not tried again here, so repeat what refused it.
    conflict = flags.status ? pendingSignIn?.ownershipConflict : undefined;
    if (conflict) {
      console.error(`❌ Relay connect failed: ${conflict.error}`);
      connectDeps.onOutcome?.(
        failureOutcome(
          "github",
          new RelayOwnershipConflictError(conflict.error, conflict.conflicts),
        ),
      );
    }
  } else {
    const pairing = await runPairing(connectDeps, options.pair);
    if (pairing.kind === "stop") return pairing.code;
    if (pairing.kind === "owned") conflict = pairing.conflict;
    else clearPendingGitHubOwnershipConflict(workspaceDir, team);
  }
  if (conflict) {
    console.log(
      "ℹ️  The GitHub sign-in is separate from these events: this worker can poll and open " +
        "pull requests while the other worker serves them.",
    );
  }
  let approvalPending = false;
  const appConfigured = githubAppConfigured(config, workspaceDir, team);
  let credentialConfigured = appConfigured;
  const tokenConfigured = githubTokenConfigured(config, workspaceDir, team);
  const code = await connectGitHubSignIn({
    workingDir: workspaceDir,
    team,
    relayUrl: connectDeps.relayUrl,
    fetchImpl: connectDeps.fetchImpl,
    getAccessToken: connectDeps.getAccessToken ?? (() => resolveAccessToken(connectDeps)),
    workspaceFlag: connectDeps.workspaceFlag,
    pat: flags.pat,
    explicitToken: tokenConfigured,
    customApp: appConfigured,
    reauthorize: flags.reauthorize,
    signInRequired: nothingToPair,
    noWait: flags.noWait,
    status: flags.status,
    ownershipConflict: conflict,
    ...options.deps,
    onOutcome(outcome) {
      if (outcome.kind === "github_authorize_pending") approvalPending = true;
      if (
        (outcome.kind === "github_credential" &&
          (outcome.credential === "oauth" || tokenConfigured)) ||
        (outcome.kind === "github_sign_in_unavailable" && outcome.usableCredential)
      ) {
        credentialConfigured = true;
      }
      connectDeps.onOutcome?.(outcome);
    },
  });
  // The repositories are still not paired: only a usable credential or an open
  // approval outranks the ownership conflict.
  return conflict && code === 0 && !approvalPending && !credentialConfigured ? 1 : code;
}
