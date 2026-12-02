// Parses `[[error_monitors]]` (Sentry issue sweeps) against the parsed repos and teams.
import type { ErrorMonitorConfig, RepoConfig } from "./config-types";
import {
  readEnvTable,
  readOptionalBoolean,
  readOptionalInteger,
  readString,
} from "./config-readers";
import { REPO_NAME_PATTERN } from "./config-teams-repos";

/** Parse and validate `[[error_monitors]]` entries. */
export function parseErrorMonitorsSection(
  tables: Record<string, unknown>[],
  ctx: {
    repos: RepoConfig[];
    repoNames: Set<string>;
    teamNames: Set<string>;
    pollIntervalSeconds: number;
  },
  errors: string[],
): ErrorMonitorConfig[] {
  const errorMonitors: ErrorMonitorConfig[] = [];
  const errorMonitorIds = new Set<string>();
  for (const [index, table] of tables.entries()) {
    const label = `[[error_monitors]][${index}]`;
    const id = readString(table, "id", label, errors);
    const provider = readString(table, "provider", label, errors);
    const requestedRepo = readString(table, "repo", label, errors);
    const repo = requestedRepo ?? (ctx.repos.length === 1 ? ctx.repos[0]?.name : undefined);
    const team = readString(table, "team", label, errors);
    const organization = readString(table, "organization", label, errors);
    const project = readString(table, "project", label, errors);

    if (!id) {
      errors.push(`${label}.id is required.`);
    } else if (!REPO_NAME_PATTERN.test(id)) {
      errors.push(
        `${label}.id "${id}" must contain only letters, digits, ".", "_" or "-" and not start with a separator.`,
      );
    } else if (errorMonitorIds.has(id.toLowerCase())) {
      errors.push(`Duplicate error monitor id "${id}". IDs must be unique.`);
    } else {
      errorMonitorIds.add(id.toLowerCase());
    }
    if (provider !== "sentry") errors.push(`${label}.provider must be "sentry".`);
    if (!repo) {
      errors.push(`${label}.repo is required in a workspace with multiple repositories.`);
    } else if (!ctx.repoNames.has(repo)) {
      errors.push(`${label}.repo "${repo}" does not match any [[repos]] name.`);
    }
    if (team && !ctx.teamNames.has(team.toLowerCase())) {
      errors.push(`${label}.team "${team}" does not match any [[teams]] name.`);
    }
    if (!organization) errors.push(`${label}.organization is required for Sentry.`);
    if (!project) errors.push(`${label}.project is required for Sentry.`);

    errorMonitors.push({
      id: id ?? "",
      provider: "sentry",
      enabled: readOptionalBoolean(table, "enabled", label, errors) ?? true,
      repo: repo ?? "",
      team,
      organization: organization ?? "",
      project: project ?? "",
      baseUrl: readString(table, "base_url", label, errors),
      query: readString(table, "query", label, errors),
      intervalSeconds:
        readOptionalInteger(table, "poll_interval", label, errors, {
          min: 1,
          message: `${label}.poll_interval must be a positive integer (seconds).`,
        }) ?? ctx.pollIntervalSeconds,
      minOccurrences:
        readOptionalInteger(table, "min_occurrences", label, errors, {
          min: 1,
          message: `${label}.min_occurrences must be a positive integer.`,
        }) ?? 5,
      maxIssuesPerTick:
        readOptionalInteger(table, "max_per_tick", label, errors, {
          min: 1,
          message: `${label}.max_per_tick must be a positive integer.`,
        }) ?? 3,
      commentOnAction: readOptionalBoolean(table, "comment_on_action", label, errors) ?? false,
      envFile: readString(table, "env_file", label, errors),
      env: readEnvTable(table, label, errors),
    });
  }
  return errorMonitors;
}
