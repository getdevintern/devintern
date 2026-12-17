/**
 * The "Repository access" rows of `worker doctor`: each repository is probed
 * with the code-host credentials its worker runs clone and fetch with.
 */

import { GITHUB_CREDENTIAL_TEAM_ENV, resolveGitHubAuth } from "@devintern/task-trackers";

import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { WORKSPACE_TEAM_ENV, buildRepoCredentialEnv, gitHubSlugFromRemote } from "../workspace/env";
import { repoCloneEnvs } from "../workspace/github-run-envs";
import { gitCredentialSources } from "../utils/git-credentials";
import {
  missingGitHubPrCredentialCheck,
  repoAccessAwaitingSignIn,
  repoMissingPrCredential,
} from "./github-credential-check";
import { repoFailureHint } from "./github-token-readiness";
import { withTimeout } from "./polled-sources";
import type { ReadinessCheck } from "./readiness";
import type { RepoAccessFailure } from "./repo-access-failure";
import { errorMessage } from "./tracker-credential-readiness";

type Env = Record<string, string | undefined>;

/** Outcome of one repository access probe. */
export type RepoAccessResult = { ok: true; detail?: string } | RepoAccessFailure;

/** One environment to probe a repository with, and which runs get it. */
interface RepoProbe {
  env: Env;
  /** Runs that use this credential, for naming them when there are several. */
  runs: string[];
  /** Teams whose own env layer supplies this `GITHUB_TOKEN`. */
  teams: string[];
}

/** The credential selection that decides whether two run envs probe the same way. */
function probeCredentialKey(env: Env, github: boolean): string {
  if (github) {
    const auth = resolveGitHubAuth(env);
    return JSON.stringify([
      env.GITHUB_TOKEN ?? "",
      env.GITHUB_APP_ID ?? "",
      auth?.kind === "oauth" ? (auth.scope.team ?? "") : null,
    ]);
  }
  return JSON.stringify(
    gitCredentialSources(env).map((source) => [
      source.url,
      source.username,
      source.tokenVar,
      env[source.tokenVar] ?? "",
    ]),
  );
}

/**
 * The environments a repository must be reachable with. Its worker runs clone
 * and fetch with each run's own credentials (a token may exist only in a
 * routing team's `env_file`), so it is probed once per distinct credential its
 * runs use, for GitHub and other code hosts alike.
 */
function repoProbes(
  repo: RepoConfig,
  config: WorkspaceConfig,
  workspaceDir: string,
  processEnv: Env,
): RepoProbe[] {
  const github = Boolean(gitHubSlugFromRemote(repo.remote));
  const repoKey = probeCredentialKey(
    { ...processEnv, ...buildRepoCredentialEnv(repo, workspaceDir) },
    github,
  );
  const probes = new Map<string, RepoProbe>();
  for (const env of repoCloneEnvs(config, repo, workspaceDir, processEnv)) {
    const key = probeCredentialKey(env, github);
    const team = env[WORKSPACE_TEAM_ENV] || env[GITHUB_CREDENTIAL_TEAM_ENV];
    const probe = probes.get(key) ?? { env, runs: [], teams: [] };
    probe.runs.push(team ? `runs for team "${team}"` : "runs without a team");
    if (team && key !== repoKey) probe.teams.push(team);
    probes.set(key, probe);
  }
  return [...probes.values()];
}

/** What to add to a failure's hint when the failing credential comes from a team. */
function teamCredentialHint(probe: RepoProbe): string {
  if (probe.teams.length === 0) return "";
  const teams = probe.teams.map((team) => `team "${team}"`).join(", ");
  return `. These runs use the env of ${teams}: fix the credential in its env_file or [teams.env]`;
}

/** The row for one failed probe of a repository. */
async function repositoryFailureCheck(
  name: string,
  repo: RepoConfig,
  probe: RepoProbe,
  result: RepoAccessFailure,
  ctx: RelayQuestionContext,
): Promise<{ check: ReadinessCheck; waits: boolean }> {
  const row = { id: "repo", label: "Repository access" } as const;
  if (result.signInFix) {
    const { hint, url } = result.signInFix;
    return {
      waits: false,
      check: {
        ...row,
        status: "fail",
        detail: `${name}: ${result.reason}`,
        hint,
        signInFix: url ? { url } : {},
      },
    };
  }
  const awaitingSignIn = await repoAccessAwaitingSignIn(
    repo.remote,
    name,
    probe.env,
    result.reason,
    ctx,
  );
  if (awaitingSignIn) return { waits: true, check: awaitingSignIn };
  return {
    waits: false,
    check: {
      ...row,
      status: "fail",
      detail: `${name}: ${result.reason}`,
      hint: repoFailureHint(repo.name, result.reason) + teamCredentialHint(probe),
    },
  };
}

type RelayQuestionContext = Parameters<typeof repoAccessAwaitingSignIn>[4];

/** "Repository access" rows: one per repository, or one per failing credential. */
export async function repositoryAccessChecks(ctx: {
  config: WorkspaceConfig;
  workspaceDir: string;
  processEnv: Env;
  offline: boolean;
  noRelay?: boolean;
  timeoutMs: number;
  checkRepoAccess: (repo: RepoConfig, env: Env) => Promise<RepoAccessResult>;
  githubOAuthSupport?: RelayQuestionContext["githubOAuthSupport"];
}): Promise<{ checks: ReadinessCheck[]; awaitingSignIn: boolean }> {
  const { config, workspaceDir, processEnv, offline, timeoutMs, checkRepoAccess } = ctx;
  let waits = false;
  const row = { id: "repo", label: "Repository access" } as const;
  const checks: ReadinessCheck[] = [];
  for (const repo of config.repos) {
    const name = `[[repos]] "${repo.name}" (${repo.remote})`;
    const missingPrCredential = repoMissingPrCredential(config, repo, workspaceDir, processEnv);
    if (offline) {
      checks.push(
        missingPrCredential
          ? await missingGitHubPrCredentialCheck(name, "skipped (--offline)", ctx)
          : {
              ...row,
              status: "warn",
              detail: `${name}: skipped (--offline)`,
              hint: "Rerun `devintern worker doctor` without --offline to check repository access",
            },
      );
      continue;
    }
    try {
      const probes = repoProbes(repo, config, workspaceDir, processEnv);
      const failures: ReadinessCheck[] = [];
      let detail: string | undefined;
      for (const probe of probes) {
        const result = await withTimeout(
          checkRepoAccess(repo, probe.env),
          timeoutMs,
          "repository check",
        );
        if (result.ok) {
          detail ??= result.detail;
          continue;
        }
        // With several credentials, say whose runs this one breaks.
        const named = probes.length > 1 ? `${name}, ${probe.runs.join(", ")}` : name;
        const failure = await repositoryFailureCheck(named, repo, probe, result, ctx);
        waits ||= failure.waits;
        failures.push(failure.check);
      }
      if (failures.length > 0) checks.push(...failures);
      else if (missingPrCredential) {
        checks.push(await missingGitHubPrCredentialCheck(name, detail ?? "", ctx));
      } else checks.push({ ...row, status: "ok", detail: `${name}${detail ? `: ${detail}` : ""}` });
    } catch (error) {
      checks.push({
        ...row,
        status: "fail",
        detail: `${name}: ${errorMessage(error)}`,
        hint: `Check the remote URL for "${repo.name}" and your network / credentials`,
      });
    }
  }
  return { checks, awaitingSignIn: waits };
}
