// Parses `[[error_monitors]]` (Sentry and Datadog issue sweeps) against the parsed repos and teams.
import {
  DATADOG_SITES,
  datadogQueryProblem,
  datadogServiceProblem,
  DEFAULT_DATADOG_SITE,
  isDatadogSite,
} from "../observability/datadog-query";
import type {
  DatadogErrorMonitorConfig,
  ErrorMonitorConfig,
  ErrorMonitorConfigBase,
  RepoConfig,
  SentryErrorMonitorConfig,
} from "./config-types";
import {
  readEnvTable,
  readOptionalBoolean,
  readOptionalInteger,
  readString,
} from "./config-readers";
import { REPO_NAME_PATTERN } from "./config-teams-repos";

interface MonitorContext {
  repos: RepoConfig[];
  repoNames: Set<string>;
  teamNames: Set<string>;
  pollIntervalSeconds: number;
}

/** The keys a provider's own reader fills in. */
type ProviderSettings<T extends ErrorMonitorConfig> = Omit<
  T,
  Exclude<keyof ErrorMonitorConfigBase, "provider" | "commentOnAction">
>;

/** Parse and validate `[[error_monitors]]` entries. */
export function parseErrorMonitorsSection(
  tables: Record<string, unknown>[],
  ctx: MonitorContext,
  errors: string[],
): ErrorMonitorConfig[] {
  const errorMonitors: ErrorMonitorConfig[] = [];
  const errorMonitorIds = new Set<string>();
  for (const [index, table] of tables.entries()) {
    const label = `[[error_monitors]][${index}]`;
    const id = readMonitorId(table, label, errorMonitorIds, errors);
    const provider = readString(table, "provider", label, errors);
    const target = readTarget(table, label, ctx, errors);
    const base = { id, ...target, ...readSharedSettings(table, label, ctx, errors) };

    if (provider === "sentry") {
      errorMonitors.push({ ...base, ...readSentrySettings(table, label, errors) });
    } else if (provider === "datadog") {
      errorMonitors.push({ ...base, ...readDatadogSettings(table, label, base.query, errors) });
    } else {
      errors.push(`${label}.provider must be "sentry" or "datadog".`);
    }
  }
  return errorMonitors;
}

function readMonitorId(
  table: Record<string, unknown>,
  label: string,
  usedIds: Set<string>,
  errors: string[],
): string {
  const id = readString(table, "id", label, errors);
  if (!id) {
    errors.push(`${label}.id is required.`);
  } else if (!REPO_NAME_PATTERN.test(id)) {
    errors.push(
      `${label}.id "${id}" must contain only letters, digits, ".", "_" or "-" and not start with a separator.`,
    );
  } else if (usedIds.has(id.toLowerCase())) {
    errors.push(`Duplicate error monitor id "${id}". IDs must be unique.`);
  } else {
    usedIds.add(id.toLowerCase());
  }
  return id ?? "";
}

/** The repo that owns the code and the optional team. */
function readTarget(
  table: Record<string, unknown>,
  label: string,
  ctx: MonitorContext,
  errors: string[],
): Pick<ErrorMonitorConfigBase, "repo" | "team"> {
  const requestedRepo = readString(table, "repo", label, errors);
  const repo = requestedRepo ?? (ctx.repos.length === 1 ? ctx.repos[0]?.name : undefined);
  const team = readString(table, "team", label, errors);
  if (!repo) {
    errors.push(`${label}.repo is required in a workspace with multiple repositories.`);
  } else if (!ctx.repoNames.has(repo)) {
    errors.push(`${label}.repo "${repo}" does not match any [[repos]] name.`);
  }
  if (team && !ctx.teamNames.has(team.toLowerCase())) {
    errors.push(`${label}.team "${team}" does not match any [[teams]] name.`);
  }
  return { repo: repo ?? "", team };
}

function readSharedSettings(
  table: Record<string, unknown>,
  label: string,
  ctx: MonitorContext,
  errors: string[],
): Omit<ErrorMonitorConfigBase, "id" | "provider" | "repo" | "team" | "commentOnAction"> {
  return {
    enabled: readOptionalBoolean(table, "enabled", label, errors) ?? true,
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
    envFile: readString(table, "env_file", label, errors),
    env: readEnvTable(table, label, errors),
  };
}

function readSentrySettings(
  table: Record<string, unknown>,
  label: string,
  errors: string[],
): ProviderSettings<SentryErrorMonitorConfig> {
  const organization = readString(table, "organization", label, errors);
  const project = readString(table, "project", label, errors);
  if (!organization) errors.push(`${label}.organization is required for Sentry.`);
  if (!project) errors.push(`${label}.project is required for Sentry.`);
  return {
    provider: "sentry",
    organization: organization ?? "",
    project: project ?? "",
    baseUrl: readString(table, "base_url", label, errors),
    commentOnAction: readOptionalBoolean(table, "comment_on_action", label, errors) ?? false,
  };
}

function readDatadogSettings(
  table: Record<string, unknown>,
  label: string,
  query: string | undefined,
  errors: string[],
): ProviderSettings<DatadogErrorMonitorConfig> {
  for (const key of ["organization", "project", "base_url"]) {
    if (table[key] !== undefined) {
      errors.push(`${label}.${key} is a Sentry setting; a Datadog monitor uses service and site.`);
    }
  }
  if (readOptionalBoolean(table, "comment_on_action", label, errors)) {
    errors.push(
      `${label}.comment_on_action is not supported for Datadog; DevIntern only reads Datadog issues.`,
    );
  }
  const service = readString(table, "service", label, errors);
  const serviceProblem = service ? datadogServiceProblem(service) : "is required for Datadog";
  if (serviceProblem) errors.push(`${label}.service ${serviceProblem}.`);
  const queryProblem = query ? datadogQueryProblem(query) : undefined;
  if (queryProblem) errors.push(`${label}.query ${queryProblem}.`);

  const site = readString(table, "site", label, errors) ?? DEFAULT_DATADOG_SITE;
  const knownSite = isDatadogSite(site);
  if (!knownSite) {
    errors.push(`${label}.site "${site}" must be one of: ${DATADOG_SITES.join(", ")}.`);
  }
  return {
    provider: "datadog",
    service: service ?? "",
    site: knownSite ? site : DEFAULT_DATADOG_SITE,
    commentOnAction: false,
  };
}
