import { readFileSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join, resolve } from "path";
import { supportsPolling, trackersSupportingPolling } from "../trackers/capabilities";
import { parseAutomationEntries } from "../automation/config";
import { parseWorkerScheduleSection } from "../worker/schedule";
import { parseToml } from "./toml";
import { isAutomationsOnly, validateAutomationsOnly } from "./worker-mode";
import { parseMcpSettings } from "./mcp-settings";
import { parseMcpServers } from "./mcp-servers";
import { parseReportingSettings } from "./reporting-settings";
import { parseTrackerSettings } from "./tracker-settings";
import { validateManualOnlyReferences, workerWorkspaceView } from "./manual-only";
import { parseNotificationsSection } from "../notifications/delivery/config";
import type { WorkspaceConfig } from "./config-types";
import { parseDashboardSection } from "./config-dashboard";
import { parseAssistantSection } from "./config-assistant";
import { parseOrchestratorSection } from "./config-orchestrator";
import { asTable, asTableArray, readString, readOptionalBoolean } from "./config-readers";
import { validateAutoMergeRules } from "./config-auto-merge";
import { parseWorkspaceSettings } from "./config-workspace-settings";
import {
  applyTeamDefaults,
  parseDefaultsSection,
  parseReposSection,
  parseTeamsSection,
  validateTeamRepos,
} from "./config-teams-repos";
import { parseErrorMonitorsSection } from "./config-error-monitors";
import { parseModelRoutingSection } from "./config-model-routing";
import { parseRoutingSection, validateTeamRouting } from "./config-routing";
import { parseEstimationsSection } from "./config-estimations";

export {
  autoMergeRequireChecksFor,
  autoMergePathsFor,
  autoMergeReviewFor,
  DEFAULT_AUTO_MERGE_METHOD,
} from "./config-auto-merge";
export {
  DEFAULT_CI_FAILURE_FIX,
  DEFAULT_DASHBOARD,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_CONCURRENCY_PER_REPO,
  DEFAULT_WORKTREES_TTL_DAYS,
} from "./config-workspace-settings";
export { DEFAULT_POLL_INTERVAL_SECONDS, gitHubSlugFromRemote } from "./config-teams-repos";
export {
  findRepo,
  findTeam,
  harnessPinnedJobs,
  requireInjectedTaskTeam,
  resolveCredentialTeam,
  resolveFleetEventTeam,
} from "./config-lookup";

export type {
  AutoMergeSettings,
  ConflictResolutionMode,
  DashboardSettings,
  DatadogErrorMonitorConfig,
  ErrorMonitorConfig,
  ErrorMonitorConfigBase,
  GitAuthorSetting,
  RepoConfig,
  RoutingRule,
  SentryErrorMonitorConfig,
  TeamConfig,
  UsageLimitResume,
  WorkerSettings,
  WorkspaceConfig,
  WorkspaceDefaults,
  WorkspaceExecutionIsolation,
  WorkspaceExecutionSettings,
  WorkspaceSettings,
} from "./config-types";

/**
 * Thrown by {@link parseWorkspaceConfig} when the TOML is invalid or violates
 * the schema. `message` keeps the historical aggregated text; `problems`
 * carries each problem separately for reporters such as `worker doctor`.
 */
export class WorkspaceConfigError extends Error {
  readonly problems: string[];

  constructor(message: string, problems: string[]) {
    super(message);
    this.name = "WorkspaceConfigError";
    this.problems = [...problems];
  }
}

/**
 * Parse and validate workspace configuration from TOML text.
 *
 * Collects every problem and throws once, so a broken config is fixable
 * in a single pass.
 *
 * @param text - Raw `workspace.toml` content.
 * @param sourceLabel - Path or label used in error messages.
 * @returns Validated {@link WorkspaceConfig}.
 * @throws When the TOML is invalid or the config violates the schema.
 */
export function parseWorkspaceConfig(
  text: string,
  sourceLabel = "workspace.toml",
): WorkspaceConfig {
  let document: Record<string, unknown>;
  try {
    document = parseToml(text);
  } catch (error) {
    const detail = `Failed to parse ${sourceLabel}: ${error instanceof Error ? error.message : String(error)}`;
    throw new WorkspaceConfigError(detail, [detail]);
  }

  const errors: string[] = [];

  const workspace = parseWorkspaceSettings(document, errors);

  const defaultsTable = asTable(document.defaults, "[defaults]", errors);
  const tracker = readString(defaultsTable, "tracker", "[defaults]", errors);
  const errorMonitorTables = asTableArray(document.error_monitors, "[[error_monitors]]", errors);

  const { teams, teamNames } = parseTeamsSection(document, errors);

  if (defaultsTable.estimate_query !== undefined) {
    errors.push(
      "[defaults].estimate_query is not supported; scheduled estimation queries belong in [[estimations]].",
    );
  }
  if (defaultsTable.default_branch !== undefined) {
    errors.push(
      "[defaults].default_branch is not supported; set default_branch on an individual [[repos]] entry instead.",
    );
  }
  const defaults = parseDefaultsSection(defaultsTable, errors);

  applyTeamDefaults(teams, defaults, errors);

  const { repos, repoNames } = parseReposSection(
    document,
    {
      prLabels: defaults.prLabels,
      prAttribution: defaults.prAttribution,
      gitAuthor: workspace.gitAuthor,
    },
    errors,
  );
  validateAutoMergeRules(workspace.autoMerge, repos, errors);

  // Only the worker polls. A workspace whose repos are all manual-only (used for local CLI
  // runs) needs no pollable fleet tracker. Single-defaults mode requires one; with [[teams]]
  // every team brings its own (a [defaults].tracker alongside teams is still honored for any
  // team that omits one). An automations-only worker polls none.
  const hasWorkerRepos = repos.length === 0 || repos.some((repo) => !repo.manualOnly);
  if (hasWorkerRepos && !isAutomationsOnly({ workspace })) {
    if (!tracker && teams.length === 0 && errorMonitorTables.length === 0) {
      errors.push('[defaults].tracker is required (e.g. tracker = "jira").');
    }
    if (tracker && !supportsPolling(tracker)) {
      errors.push(
        `[defaults].tracker "${tracker}" does not support polling. ` +
          `Pollable trackers: ${trackersSupportingPolling().join(", ")}.`,
      );
    }
  }

  validateTeamRepos(teams, repoNames, errors);

  const errorMonitors = parseErrorMonitorsSection(
    errorMonitorTables,
    { repos, repoNames, teamNames, pollIntervalSeconds: defaults.pollIntervalSeconds },
    errors,
  );

  const routing = parseRoutingSection(document, { repoNames, teamNames }, errors);

  validateTeamRouting(teams, repos, routing, errors);
  const modelRouting = parseModelRoutingSection(document, repoNames, errors);

  const automationResult = parseAutomationEntries(document.automations, {
    sourceLabel,
    repoNames,
  });
  errors.push(...automationResult.errors);
  validateAutomationsOnly(workspace, automationResult.automations, errors);

  const workerTable = asTable(document.worker, "[worker]", errors);
  const schedule = parseWorkerScheduleSection(workerTable.schedule, "[worker.schedule]");
  errors.push(...schedule.errors);
  const autoUpdate = readOptionalBoolean(workerTable, "auto_update", "[worker]", errors) ?? true;

  const estimations = parseEstimationsSection(document, tracker, teams, errors);

  const dashboard = parseDashboardSection(document, errors);
  const assistant = parseAssistantSection(document, errors);
  const orchestrator = parseOrchestratorSection(document, errors);
  const notifications = parseNotificationsSection(document.notifications, errors);

  validateManualOnlyReferences(
    repos,
    {
      teams,
      errorMonitors,
      routing,
      automations: automationResult.automations,
    },
    errors,
  );

  const trackerSettings = parseTrackerSettings(document.trackers, errors);
  // Validated here so a bad table is flagged; read per failure by loadWorkspaceReportingSettings.
  parseReportingSettings(document.reporting, errors);
  // Validated here so a bad table is flagged; read per tool call by loadWorkspaceMcpSettings.
  parseMcpSettings(document.mcp, errors);
  const mcpServers = parseMcpServers(document.mcp_servers, new Set(repoNames), errors);

  if (errors.length > 0) {
    throw new WorkspaceConfigError(`Invalid ${sourceLabel}:\n- ${errors.join("\n- ")}`, errors);
  }

  return {
    workspace,
    dashboard,
    assistant,
    orchestrator,
    worker: { schedule: schedule.config, autoUpdate },
    notifications,
    defaults,
    teams,
    repos,
    errorMonitors,
    routing,
    ...(modelRouting.length > 0 ? { modelRouting } : {}),
    automations: automationResult.automations,
    estimations,
    trackerSettings,
    mcpServers,
  };
}

/** {@link loadWorkspaceConfig} filtered to what the worker runs. */
export function loadWorkerWorkspaceConfig(path: string): WorkspaceConfig {
  return workerWorkspaceView(loadWorkspaceConfig(path));
}

/**
 * Load and validate a `workspace.toml` from disk.
 *
 * @param path - Absolute path of the workspace config file.
 * @returns Validated {@link WorkspaceConfig}.
 * @throws When the file is missing, unreadable, or invalid.
 */
export function loadWorkspaceConfig(path: string): WorkspaceConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(
      `Cannot read workspace config at ${path}: ${error instanceof Error ? error.message : String(error)}\n` +
        "Run `devintern worker scaffold` to create one.",
    );
  }
  return parseWorkspaceConfig(text, path);
}

/**
 * Resolve a `pipeline_file` reference against the workspace directory.
 *
 * A leading `~/` expands to the home directory, relative paths are
 * workspace-relative (normally `~/.devintern`), and absolute paths are
 * returned unchanged, so the result is always absolute.
 *
 * @param workspaceDir - Workspace home directory.
 * @param file - The declared `pipeline_file` value.
 */
export function resolveWorkspacePipelinePath(workspaceDir: string, file: string): string {
  if (file === "~" || file.startsWith("~/") || file.startsWith("~\\")) {
    return join(homedir(), file.slice(1));
  }
  return isAbsolute(file) ? file : resolve(workspaceDir, file);
}
