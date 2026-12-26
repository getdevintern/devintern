/** Check and write Datadog error monitors for `devintern worker connect datadog`. */

import { SourceFetchError } from "../acquirers/source-fetch";
import { DATADOG_WINDOW_DAYS, DatadogClient } from "../observability/datadog-client";
import {
  DATADOG_SITES,
  DEFAULT_DATADOG_SITE,
  datadogQueryProblem,
  datadogServiceProblem,
  isDatadogSite,
} from "../observability/datadog-query";
import type { DatadogSite } from "../observability/datadog-query";
import { findDatadogErrorMonitor, writeDatadogErrorMonitor } from "../workspace/datadog-monitor";
import type { ErrorMonitorToken } from "../workspace/error-monitor-file";
import { loadMonitorWorkspace, setUpTokenMonitors } from "./worker-token-monitors";
import type { TokenMonitorFailure, TokenMonitorOutcome } from "./worker-token-monitors";

export interface DatadogValidationOptions {
  accessToken: string;
  site: DatadogSite;
  service: string;
  query?: string;
}

/** What to watch and how, from flags or answers. */
export interface DatadogSetupOptions {
  workspaceDir: string;
  repoName?: string;
  site?: string;
  services: string[];
  query?: string;
  /** Replace the token of monitors that already exist. */
  yes: boolean;
  /** Read only once the settings are valid. */
  readToken: () => ErrorMonitorToken | TokenMonitorFailure<"missing_token" | "env_file_unreadable">;
  validateDatadog?: (options: DatadogValidationOptions) => Promise<number>;
}

export interface DatadogMonitorReport {
  id: string;
  service: string;
  site: DatadogSite;
  repo: string;
  /** Workspace-relative file holding the monitor's token, when it has one. */
  envFile?: string;
  action: TokenMonitorOutcome["action"];
  /** Open issues that matched in the last {@link DATADOG_WINDOW_DAYS} days. */
  openIssues: number;
}

export type DatadogSetupResult =
  | { ok: true; monitors: DatadogMonitorReport[]; warnings: string[] }
  | TokenMonitorFailure<
      | "missing_flags"
      | "missing_token"
      | "env_file_unreadable"
      | "invalid_datadog_site"
      | "invalid_datadog_service"
      | "invalid_datadog_query"
      | "repo_required"
      | "unknown_repo"
      | "monitor_exists"
      | "datadog_validation_failed"
      | "write_failed"
    >;

/** Run the search the worker polls with. */
async function searchOpenIssues(options: DatadogValidationOptions): Promise<number> {
  try {
    return (await new DatadogClient(options).fetchIssues()).length;
  } catch (error) {
    // Datadog answers 401 for a token of another site too, so say which one was asked.
    if (error instanceof SourceFetchError && error.httpStatus === 401) {
      throw new Error(
        `${error.message}; it is wrong, expired, or revoked, or belongs to another site`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** The settings that are wrong before anything is read or requested. */
function settingsProblem(
  options: DatadogSetupOptions,
  site: string,
): Exclude<DatadogSetupResult, { ok: true }> | undefined {
  if (options.services.length === 0) {
    return {
      ok: false,
      code: "missing_flags",
      error: "Missing --service: the non-interactive Datadog setup needs the service to watch.",
      missing: ["--service"],
    };
  }
  if (!isDatadogSite(site)) {
    return {
      ok: false,
      code: "invalid_datadog_site",
      error: `--site must be one of: ${DATADOG_SITES.join(", ")} (got "${site}").`,
    };
  }
  for (const service of options.services) {
    const problem = datadogServiceProblem(service);
    if (problem) {
      return { ok: false, code: "invalid_datadog_service", error: `--service ${problem}.` };
    }
  }
  const queryProblem = options.query && datadogQueryProblem(options.query);
  return queryProblem
    ? { ok: false, code: "invalid_datadog_query", error: `--query ${queryProblem}.` }
    : undefined;
}

/**
 * Validate and add (or, with `yes`, refresh) the Datadog monitors of every
 * service. Nothing is written unless every service validates.
 */
export async function setUpDatadogMonitors(
  options: DatadogSetupOptions,
): Promise<DatadogSetupResult> {
  const { workspaceDir, services } = options;
  const site = options.site?.trim().toLowerCase() || DEFAULT_DATADOG_SITE;
  const query = options.query?.trim() || undefined;
  const problem = settingsProblem({ ...options, query }, site);
  if (problem) return problem;
  if (!isDatadogSite(site)) throw new Error(`Unchecked Datadog site ${site}`);

  const workspace = loadMonitorWorkspace(workspaceDir, options.repoName);
  if ("ok" in workspace) return workspace;
  const { config, repo } = workspace;
  const token = options.readToken();
  if ("ok" in token) return token;

  const validate = options.validateDatadog ?? searchOpenIssues;
  const result = await setUpTokenMonitors({
    vendor: "Datadog",
    workspaceDir,
    token,
    targets: services,
    query,
    yes: options.yes,
    find: (service) => findDatadogErrorMonitor(config, { site, service, repo, query }),
    // An existing monitor keeps its query, so that is the search to check.
    validate: (service, existing) =>
      validate({
        accessToken: token.value,
        site,
        service,
        query: existing ? existing.query : query,
      }),
    validationCode: "datadog_validation_failed",
    describeRejection: (service, message) =>
      `Could not search service "${service}" on ${site}: ${message}`,
    write: (service) =>
      writeDatadogErrorMonitor(workspaceDir, { site, service, repo, query }, token.value),
  });
  if (!result.ok) return result;

  const silent = result.monitors.filter((monitor) => monitor.matchingIssues === 0);
  return {
    ok: true,
    monitors: result.monitors.map(({ target, id, envFile, action, matchingIssues }) => ({
      id,
      service: target,
      site,
      repo,
      envFile,
      action,
      openIssues: matchingIssues,
    })),
    warnings: [
      ...result.warnings,
      ...silent.map(
        ({ target }) =>
          `No open issue matches service "${target}" on ${site} in the last ${DATADOG_WINDOW_DAYS} days. ` +
          "A mistyped service name looks the same as a healthy service, so check the name in Datadog.",
      ),
    ],
  };
}
