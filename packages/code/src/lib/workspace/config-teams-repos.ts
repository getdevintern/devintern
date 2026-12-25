// Parses `[[teams]]`, `[defaults]` and `[[repos]]`, applies team defaults, and
// checks that each team's fixed repo exists.
import { isAbsolute } from "path";
import { supportsPolling, trackersSupportingPolling } from "../trackers/capabilities";
import { DEPENDENCY_MODES, isDependencyMode } from "../dependencies/gate";
import type { DependencyMode } from "../dependencies/gate";
import { isPlanApprovalMode, PLAN_APPROVAL_MODES } from "../task/plan-approval/mode";
import type { PlanApprovalMode } from "../task/plan-approval/mode";
import { readTeamPrFlags } from "./config-team-prs";
import { repoAutoMergeReview } from "./config-auto-merge";
import { readPrBodySettings } from "./config-pr";
import type { PrBodySettings } from "./config-pr";
import { readGitAuthor } from "./config-workspace-settings";
import { DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT } from "../worker/harness-quota";
import type {
  GitAuthorSetting,
  RepoConfig,
  TeamConfig,
  UsageLimitResume,
  WorkspaceDefaults,
} from "./config-types";
import {
  asTableArray,
  readEnvTable,
  readGlobList,
  readOptionalBoolean,
  readOptionalInteger,
  readString,
} from "./config-readers";

export const DEFAULT_POLL_INTERVAL_SECONDS = 60;

/**
 * Extract the `owner/repo` slug from a github.com remote URL (SSH or HTTPS).
 *
 * @returns The slug, or `null` for non-GitHub remotes.
 */
export function gitHubSlugFromRemote(remote: string): string | null {
  const match = remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/);
  return match?.[1] ?? null;
}

/** Repo names double as directory names; keep them filesystem-safe. */
export const REPO_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Parse `[[teams]]` entries and collect their lowercased names. */
export function parseTeamsSection(
  document: Record<string, unknown>,
  errors: string[],
): { teams: TeamConfig[]; teamNames: Set<string> } {
  const teams: TeamConfig[] = [];
  const teamNames = new Set<string>();
  for (const [index, table] of asTableArray(document.teams, "[[teams]]", errors).entries()) {
    const label = `[[teams]][${index}]`;
    const name = readString(table, "name", label, errors);
    if (!name) {
      errors.push(`${label}.name is required.`);
    } else if (!REPO_NAME_PATTERN.test(name)) {
      errors.push(
        `${label}.name "${name}" must contain only letters, digits, ".", "_" or "-" and not start with a separator.`,
      );
    } else if (teamNames.has(name.toLowerCase())) {
      errors.push(`Duplicate team name "${name}". Team names must be unique.`);
    } else {
      teamNames.add(name.toLowerCase());
    }
    const teamTracker = readString(table, "tracker", label, errors);
    if (teamTracker && !supportsPolling(teamTracker)) {
      errors.push(
        `${label}.tracker "${teamTracker}" does not support polling. ` +
          `Pollable trackers: ${trackersSupportingPolling().join(", ")}.`,
      );
    }
    teams.push({
      name: name ?? "",
      tracker: teamTracker ?? "",
      taskQuery: readString(table, "task_query", label, errors),
      repo: readString(table, "repo", label, errors),
      envFile: readString(table, "env_file", label, errors),
      env: readEnvTable(table, label, errors),
      ...optionalDependencyMode(table, label, errors),
      ...optionalUsageLimitResume(table, label, errors),
    });
  }
  return { teams, teamNames };
}

/** Parse the `[defaults]` table into fleet-wide defaults. */
export function parseDefaultsSection(
  defaultsTable: Record<string, unknown>,
  errors: string[],
): WorkspaceDefaults {
  return {
    tracker: readString(defaultsTable, "tracker", "[defaults]", errors) ?? "",
    taskQuery: readString(defaultsTable, "task_query", "[defaults]", errors),
    workerTaskArgs: readString(defaultsTable, "worker_task_args", "[defaults]", errors),
    ...readPrBodySettings(defaultsTable, "[defaults]", {}, errors),
    pipelineFile: readString(defaultsTable, "pipeline_file", "[defaults]", errors),
    pollIntervalSeconds:
      readOptionalInteger(defaultsTable, "poll_interval", "[defaults]", errors, {
        min: 1,
        message: "[defaults].poll_interval must be a positive integer (seconds).",
      }) ?? DEFAULT_POLL_INTERVAL_SECONDS,
    dependencyMode: readDependencyMode(defaultsTable, errors),
    ...optionalUsageLimitResume(defaultsTable, "[defaults]", errors),
    ...optionalPlanApproval(defaultsTable, "[defaults]", errors),
    harnessQuotaReservePercent:
      readOptionalInteger(defaultsTable, "harness_quota_reserve_percent", "[defaults]", errors, {
        min: 0,
        max: 100,
        message: "[defaults].harness_quota_reserve_percent must be an integer between 0 and 100.",
      }) ?? DEFAULT_HARNESS_QUOTA_RESERVE_PERCENT,
  };
}

/** An optional `usage_limit_resume` key (`[defaults]`, `[[repos]]` or `[[teams]]`). */
function optionalUsageLimitResume(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): { usageLimitResume?: UsageLimitResume } {
  const raw = readString(table, "usage_limit_resume", label, errors);
  if (raw === undefined) return {};
  if (raw === "failover" || raw === "wait") return { usageLimitResume: raw };
  errors.push(`${label}.usage_limit_resume must be one of: failover, wait.`);
  return {};
}

/** An optional `plan_approval` key (`[defaults]` or `[[repos]]`). */
function optionalPlanApproval(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): { planApproval?: PlanApprovalMode } {
  const raw = readString(table, "plan_approval", label, errors);
  if (raw === undefined) return {};
  if (isPlanApprovalMode(raw)) return { planApproval: raw };
  errors.push(`${label}.plan_approval must be one of: ${PLAN_APPROVAL_MODES.join(", ")}.`);
  return {};
}

/** Report `plan_approval` settings that need the ticket comments `--skip-comments` turns off. */
export function validatePlanApprovalComments(
  defaults: WorkspaceDefaults,
  repos: RepoConfig[],
  errors: string[],
): void {
  if (!defaults.workerTaskArgs?.trim().split(/\s+/).includes("--skip-comments")) return;
  const settings = [
    { key: "[defaults].plan_approval", mode: defaults.planApproval },
    ...repos.map(({ name, planApproval }) => ({
      key: `[[repos]] "${name}".plan_approval`,
      mode: planApproval,
    })),
  ];
  for (const { key, mode } of settings) {
    if (mode === undefined || mode === "off") continue;
    errors.push(
      `${key} = "${mode}" posts plans as ticket comments, but [defaults].worker_task_args has ` +
        `--skip-comments. Remove --skip-comments or set ${key} to "off".`,
    );
  }
}

/** A repo's `plan_approval`, falling back to `[defaults]`. */
export function resolvePlanApproval(
  defaults: Pick<WorkspaceDefaults, "planApproval">,
  repo: Pick<RepoConfig, "planApproval">,
): PlanApprovalMode {
  return repo.planApproval ?? defaults.planApproval ?? "off";
}

/**
 * `[defaults].dependency_mode`: `stacked` or `merged`; unset stays
 * `undefined` so each task resolves its repo's default (`resolveDependencyMode`).
 */
function readDependencyMode(
  defaultsTable: Record<string, unknown>,
  errors: string[],
): DependencyMode | undefined {
  return optionalDependencyMode(defaultsTable, "[defaults]", errors).dependencyMode;
}

/** An optional `dependency_mode` key (`[defaults]` or a `[[teams]]` entry). */
function optionalDependencyMode(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): { dependencyMode?: DependencyMode } {
  const raw = readString(table, "dependency_mode", label, errors);
  if (raw === undefined) return {};
  if (isDependencyMode(raw)) return { dependencyMode: raw };
  errors.push(`${label}.dependency_mode must be one of: ${DEPENDENCY_MODES.join(", ")}.`);
  return {};
}

/** Fill each team's omitted tracker/query from `[defaults]`, reporting gaps. */
export function applyTeamDefaults(
  teams: TeamConfig[],
  defaults: WorkspaceDefaults,
  errors: string[],
): void {
  for (const team of teams) {
    if (!team.tracker) {
      team.tracker = defaults.tracker;
    }
    if (!team.tracker && team.name) {
      errors.push(
        `[[teams]] "${team.name}" needs a tracker: set its own tracker or [defaults].tracker.`,
      );
    }
    if (!team.taskQuery) {
      team.taskQuery = defaults.taskQuery;
    }
    if (!team.taskQuery && team.name) {
      errors.push(
        `[[teams]] "${team.name}" needs a task_query: set its own or [defaults].task_query.`,
      );
    }
  }
}

/** Parse `[[repos]]` entries and collect their names. */
export function parseReposSection(
  document: Record<string, unknown>,
  inherited: PrBodySettings & { gitAuthor: GitAuthorSetting | undefined },
  errors: string[],
): { repos: RepoConfig[]; repoNames: Set<string> } {
  const repos: RepoConfig[] = [];
  const repoNames = new Set<string>();
  for (const [index, table] of asTableArray(document.repos, "[[repos]]", errors).entries()) {
    const label = `[[repos]][${index}]`;
    const name = readString(table, "name", label, errors);
    const remote = readString(table, "remote", label, errors);
    const path = readString(table, "path", label, errors);
    if (!name) {
      errors.push(`${label}.name is required.`);
    } else if (!REPO_NAME_PATTERN.test(name)) {
      errors.push(
        `${label}.name "${name}" must contain only letters, digits, ".", "_" or "-" and not start with a separator.`,
      );
    } else if (repoNames.has(name)) {
      errors.push(`Duplicate repo name "${name}". Repo names must be unique.`);
    } else {
      repoNames.add(name);
    }
    const manualOnlyFlag = table.manual_only === true;
    if (path !== undefined && (!isAbsolute(path) || !manualOnlyFlag || remote)) {
      errors.push(
        `${label}.path must be an absolute directory and is only for manual_only repos without a remote.`,
      );
    }
    if (!remote && path === undefined) {
      errors.push(`${label}.remote is required (git URL).`);
    }
    if (!name || (!remote && path === undefined)) {
      continue;
    }
    const env = readEnvTable(table, label, errors);
    const manualOnly = readOptionalBoolean(table, "manual_only", label, errors);
    const requireChecks = readOptionalBoolean(table, "auto_merge_require_checks", label, errors);
    const gitAuthor = readGitAuthor(table, label, errors) ?? inherited.gitAuthor;
    repos.push({
      name,
      remote: remote ?? "",
      ...(path === undefined ? {} : { path }),
      defaultBranch: readString(table, "default_branch", label, errors),
      ...readPrBodySettings(table, label, inherited, errors),
      ...(gitAuthor ? { gitAuthor } : {}),
      pipelineFile: readString(table, "pipeline_file", label, errors),
      ...optionalUsageLimitResume(table, label, errors),
      ...optionalPlanApproval(table, label, errors),
      ...(table.auto_merge_safe_paths === undefined
        ? {}
        : { autoMergeSafePaths: readGlobList(table, "auto_merge_safe_paths", label, errors) }),
      ...(table.auto_merge_deny_paths === undefined
        ? {}
        : { autoMergeDenyPaths: readGlobList(table, "auto_merge_deny_paths", label, errors) }),
      ...(table.auto_merge_review_paths === undefined
        ? {}
        : {
            autoMergeReviewPaths: readGlobList(table, "auto_merge_review_paths", label, errors),
          }),
      ...repoAutoMergeReview(table, label, errors),
      ...(requireChecks === undefined ? {} : { autoMergeRequireChecks: requireChecks }),
      envFile: readString(table, "env_file", label, errors),
      ...readTeamPrFlags(
        table,
        label,
        name,
        Boolean(env.GITHUB_REPO ?? gitHubSlugFromRemote(remote ?? "")),
        errors,
      ),
      ...(manualOnly === true ? { manualOnly } : {}),
      env,
    });
  }
  return { repos, repoNames };
}

/** Report teams whose fixed `repo` does not match a `[[repos]]` name. */
export function validateTeamRepos(
  teams: TeamConfig[],
  repoNames: Set<string>,
  errors: string[],
): void {
  for (const team of teams) {
    if (team.repo && !repoNames.has(team.repo)) {
      errors.push(
        `[[teams]] "${team.name}".repo "${team.repo}" does not match any [[repos]] name.`,
      );
    }
  }
}
