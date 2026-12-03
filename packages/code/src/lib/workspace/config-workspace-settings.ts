// Parses `[workspace]` and `[workspace.execution]`: concurrency, isolation,
// dashboard, conflict-resolution policy, auto-merge and git author settings.
import type { CronOrIntervalSchedule } from "../automation/config";
import { parseCronOrIntervalSchedule } from "../automation/config";
import { parseAgentSelection } from "../agent/selection";
import { parseExecutionMemory } from "./config-memory";
import { parseDailyCaps } from "./config-daily-caps";
import { parseAutoMergeSettings } from "./config-auto-merge";
import { readWorkerMode } from "./worker-mode";
import type {
  ConflictResolutionMode,
  GitAuthorSetting,
  WorkspaceExecutionIsolation,
  WorkspaceSettings,
} from "./config-types";
import { asTable, readOptionalBoolean, readOptionalInteger, readString } from "./config-readers";

export const DEFAULT_WORKTREES_TTL_DAYS = 7;
export const DEFAULT_DASHBOARD = true;
export const DEFAULT_CI_FAILURE_FIX = false;
const DEFAULT_CONFLICT_RESOLUTION: ConflictResolutionMode = "auto";
export const DEFAULT_MAX_CONCURRENCY = 1;
export const DEFAULT_MAX_CONCURRENCY_PER_REPO = 1;

/** Parse `[workspace]` / `[workspace.execution]` settings. */
export function parseWorkspaceSettings(
  document: Record<string, unknown>,
  errors: string[],
): WorkspaceSettings {
  const workspaceTable = asTable(document.workspace, "[workspace]", errors);
  const executionTable = asTable(workspaceTable.execution, "[workspace.execution]", errors);
  const isolationRaw = readString(executionTable, "isolation", "[workspace.execution]", errors);
  let isolation: WorkspaceExecutionIsolation | undefined;
  if (isolationRaw === "best_effort_host") {
    isolation = isolationRaw;
  } else if (isolationRaw) {
    errors.push(
      '[workspace.execution].isolation must be "best_effort_host". Isolated execution is not available yet.',
    );
  }
  const maxConcurrency =
    readOptionalInteger(executionTable, "max_concurrency", "[workspace.execution]", errors, {
      min: 1,
      message: "[workspace.execution].max_concurrency must be a positive integer.",
    }) ?? DEFAULT_MAX_CONCURRENCY;
  const maxConcurrencyPerRepo =
    readOptionalInteger(
      executionTable,
      "max_concurrency_per_repo",
      "[workspace.execution]",
      errors,
      {
        min: 1,
        message: "[workspace.execution].max_concurrency_per_repo must be a positive integer.",
      },
    ) ?? DEFAULT_MAX_CONCURRENCY_PER_REPO;
  const memory = parseExecutionMemory(executionTable, errors);
  const dailyCaps = parseDailyCaps(executionTable, errors);
  if (maxConcurrencyPerRepo > maxConcurrency) {
    errors.push(
      "[workspace.execution].max_concurrency_per_repo cannot exceed [workspace.execution].max_concurrency.",
    );
  }
  if ((maxConcurrency > 1 || maxConcurrencyPerRepo > 1) && !isolation) {
    errors.push(
      '[workspace.execution].isolation = "best_effort_host" is required when concurrency is greater than 1.',
    );
  }
  const worktreesTtlDays =
    readOptionalInteger(workspaceTable, "worktrees_ttl_days", "[workspace]", errors, {
      min: 1,
      message: "[workspace].worktrees_ttl_days must be a positive integer.",
    }) ?? DEFAULT_WORKTREES_TTL_DAYS;
  const dashboard =
    readOptionalBoolean(workspaceTable, "dashboard", "[workspace]", errors) ?? DEFAULT_DASHBOARD;
  const dashboardPort = readOptionalInteger(
    workspaceTable,
    "dashboard_port",
    "[workspace]",
    errors,
    {
      min: 1,
      max: 65535,
      message: "[workspace].dashboard_port must be an integer between 1 and 65535.",
    },
  );
  const ciFailureFix =
    readOptionalBoolean(workspaceTable, "ci_failure_fix", "[workspace]", errors) ??
    DEFAULT_CI_FAILURE_FIX;
  const { conflictResolution, conflictSchedule } = parseConflictPolicy(workspaceTable, errors);
  const conflictAgent = parseAgentSelection(
    workspaceTable,
    { label: "[workspace]", keyPrefix: "conflict_resolution_" },
    errors,
  );
  const autoMerge = parseAutoMergeSettings(workspaceTable, errors);
  const gitAuthor = readGitAuthor(workspaceTable, "[workspace]", errors);

  return {
    mode: readWorkerMode(workspaceTable, errors),
    execution: { isolation, maxConcurrency, maxConcurrencyPerRepo, ...memory, ...dailyCaps },
    worktreesTtlDays,
    dashboard,
    dashboardPort,
    ciFailureFix,
    conflictResolution,
    conflictSchedule,
    ...(Object.keys(conflictAgent).length > 0 ? { conflictAgent } : {}),
    autoMerge,
    ...(gitAuthor ? { gitAuthor } : {}),
  };
}

/**
 * `git_author_name` + `git_author_email` of one table. Both or neither: a
 * name alone would be paired with an unrelated email.
 */
export function readGitAuthor(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): GitAuthorSetting | undefined {
  const name = readString(table, "git_author_name", label, errors)?.trim();
  const email = readString(table, "git_author_email", label, errors)?.trim();
  if (!name && !email) return undefined;
  if (!name || !email) {
    errors.push(`${label}: set both git_author_name and git_author_email, or neither.`);
    return undefined;
  }
  if (/[<>\n]/.test(name) || !/^[^\s<>@]+@[^\s<>@]+$/.test(email)) {
    errors.push(
      `${label}.git_author_name / git_author_email must be a plain name and an email address (e.g. "DevIntern Bot" and "bot@example.com").`,
    );
    return undefined;
  }
  return { name, email };
}

/** Parse `[workspace].conflict_resolution` and its optional schedule. */
function parseConflictPolicy(
  workspaceTable: Record<string, unknown>,
  errors: string[],
): { conflictResolution: ConflictResolutionMode; conflictSchedule?: CronOrIntervalSchedule } {
  const raw = readString(workspaceTable, "conflict_resolution", "[workspace]", errors);
  let conflictResolution: ConflictResolutionMode = DEFAULT_CONFLICT_RESOLUTION;
  let conflictSchedule: CronOrIntervalSchedule | undefined;
  if (raw === "scheduled") {
    conflictResolution = "scheduled";
    conflictSchedule = parseCronOrIntervalSchedule(
      workspaceTable,
      {
        label: "[workspace]",
        cronKey: "conflict_resolution_cron",
        intervalKey: "conflict_resolution_interval",
      },
      errors,
    );
  } else if (raw === "disabled") {
    conflictResolution = "disabled";
  } else if (raw && raw !== "auto") {
    errors.push(`[workspace].conflict_resolution must be "auto", "scheduled", or "disabled".`);
  }
  if (raw !== "scheduled") {
    for (const key of ["conflict_resolution_cron", "conflict_resolution_interval"] as const) {
      if (workspaceTable[key] !== undefined) {
        errors.push(`[workspace].${key} is only used when conflict_resolution = "scheduled".`);
      }
    }
  }
  return { conflictResolution, conflictSchedule };
}
