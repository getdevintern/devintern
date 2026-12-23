/**
 * Which configured repositories Free for public repositories covers, for
 * `worker doctor`, `worker init`, and `worker service install`. Enforcement
 * stays in `worker/repo-access.ts`; this only reports it, with the reason.
 */

import { PRManager } from "../code-host/manager";
import { parseGitLabHostAliases, parseGitRemoteUrl } from "../code-host/provider";
import type { RepositoryVisibility } from "../code-host/shared";
import type { RepoConfig, WorkspaceConfig } from "../workspace/config";
import { buildFleetEventEnv } from "../workspace/env";
import { lookupWorkspaceRepoVisibility } from "../workspace/repo-access-setup";
import { withTimeout } from "./polled-sources";
import type { ReadinessCheck } from "./readiness";
import type { WorkerEntitlementLike } from "./worker-entitlement";

/** User-facing name of the `public-repos` tier. */
export const FREE_TIER_NAME = "Free for public repositories";

export type RepoCoverageReason =
  | "public"
  | "private"
  | "internal"
  | "visibility_unknown"
  | "no_remote";

/** Whether the free tier covers one configured repository, and why. */
export interface RepoCoverage {
  repo: string;
  covered: boolean;
  reason: RepoCoverageReason;
  /** `polling_only`: the relay does not serve this repository on the free tier. */
  relay?: "polling_only";
}

/** How a repository's visibility is read (injectable for tests). */
export interface RepoCoverageProbes {
  visibility?: (
    config: WorkspaceConfig,
    repo: RepoConfig,
    workspaceDir: string,
  ) => Promise<RepositoryVisibility | undefined>;
  isInternal?: (
    config: WorkspaceConfig,
    repo: RepoConfig,
    workspaceDir: string,
  ) => Promise<boolean>;
}

export const UNCOVERED_REASONS: Record<Exclude<RepoCoverageReason, "public">, string> = {
  private: "private repository",
  internal: "GitLab internal project, which counts as private",
  visibility_unknown: "visibility unknown, which counts as private",
  no_remote: "no remote to check",
};

function isInternalProject(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
): Promise<boolean> {
  const env = buildFleetEventEnv(config, repo, workspaceDir);
  return new PRManager(env).isInternalRepository(repo.remote);
}

function isGitLab(config: WorkspaceConfig, repo: RepoConfig, workspaceDir: string): boolean {
  const env = buildFleetEventEnv(config, repo, workspaceDir);
  const remote = parseGitRemoteUrl(repo.remote, {
    gitlabBaseUrl: env.GITLAB_CODE_HOST_URL,
    gitlabHostAliases: parseGitLabHostAliases(env.GITLAB_CODE_HOST_ALIASES),
  });
  return remote?.provider === "gitlab";
}

async function repoCoverage(
  config: WorkspaceConfig,
  repo: RepoConfig,
  workspaceDir: string,
  timeoutMs: number,
  probes: RepoCoverageProbes,
): Promise<RepoCoverage> {
  const uncovered = (reason: RepoCoverageReason): RepoCoverage => ({
    repo: repo.name,
    covered: false,
    reason,
  });
  if (!repo.remote) return uncovered("no_remote");
  try {
    const lookup = probes.visibility ?? lookupWorkspaceRepoVisibility;
    const visibility = await withTimeout(
      lookup(config, repo, workspaceDir),
      timeoutMs,
      "visibility lookup",
    );
    if (visibility === "public") {
      return {
        repo: repo.name,
        covered: true,
        reason: "public",
        ...(isGitLab(config, repo, workspaceDir) ? { relay: "polling_only" as const } : {}),
      };
    }
    if (visibility !== "private") return uncovered("visibility_unknown");
    const internal = await withTimeout(
      (probes.isInternal ?? isInternalProject)(config, repo, workspaceDir),
      timeoutMs,
      "visibility lookup",
    ).catch(() => false);
    return uncovered(internal ? "internal" : "private");
  } catch {
    return uncovered("visibility_unknown");
  }
}

function coverageCheck(coverage: RepoCoverage): ReadinessCheck {
  const base = { id: "repo-plan", label: "Plan coverage", coverage } as const;
  const name = `[[repos]] "${coverage.repo}"`;
  if (coverage.covered) {
    const relay =
      coverage.relay === "polling_only"
        ? "; the relay is unavailable for GitLab on this tier, polling is used"
        : "";
    return { ...base, status: "ok", detail: `${name}: runs free (public repository)${relay}` };
  }
  const reason = coverage.reason as Exclude<RepoCoverageReason, "public">;
  return {
    ...base,
    status: "warn",
    detail: `${name}: needs Solo or Team (${UNCOVERED_REASONS[reason]})`,
    hint:
      reason === "visibility_unknown"
        ? "If the repository is public, check that the configured token can read it, then rerun `devintern worker doctor`"
        : "The worker holds this repository until the account has a paid license (https://devintern.com/pricing)",
  };
}

/**
 * The entitlement row, followed by one coverage row per repository under the
 * `public-repos` scope. A workspace with no covered repository fails: the
 * worker would hold everything.
 */
export async function planCoverageChecks(
  entitlement: ReadinessCheck,
  license: WorkerEntitlementLike,
  options: {
    config: WorkspaceConfig | undefined;
    workspaceDir: string;
    timeoutMs: number;
    probes?: RepoCoverageProbes;
  },
): Promise<ReadinessCheck[]> {
  const { config, workspaceDir, timeoutMs, probes = {} } = options;
  if (!license.valid || license.scope !== "public-repos") return [entitlement];
  const coverage = await Promise.all(
    (config?.repos ?? []).map((repo) =>
      repoCoverage(config!, repo, workspaceDir, timeoutMs, probes),
    ),
  );
  const rows = coverage.map(coverageCheck);
  if (coverage.length > 0 && coverage.every((entry) => !entry.covered)) {
    return [
      {
        ...entitlement,
        status: "fail",
        detail: `${FREE_TIER_NAME} covers none of the configured repositories`,
        hint: "Private repositories need Solo or Team, or set LICENSE_KEY in the workspace .env (https://devintern.com/pricing)",
      },
      ...rows,
    ];
  }
  return [
    {
      ...entitlement,
      detail:
        `${FREE_TIER_NAME} (signed-in account): public repositories run free; ` +
        "private ones need Solo or Team, or the Worker Pilot",
    },
    ...rows,
  ];
}

/** The workspace without the repositories the free tier holds (for relay checks). */
export function withoutUncoveredRepos(
  config: WorkspaceConfig | undefined,
  checks: readonly ReadinessCheck[],
): WorkspaceConfig | undefined {
  const held = new Set(
    checks.flatMap((check) =>
      check.coverage && (!check.coverage.covered || check.coverage.relay === "polling_only")
        ? [check.coverage.repo]
        : [],
    ),
  );
  if (!config || held.size === 0) return config;
  return { ...config, repos: config.repos.filter((repo) => !held.has(repo.name)) };
}
