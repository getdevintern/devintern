/**
 * Connecting Sentry through the DevIntern integration: authorize it, then write
 * one `[[error_monitors]]` entry per chosen project, pinned to a repository.
 * Shared by `worker connect sentry` and the `worker init` Sentry step.
 */

import { registerSentryApp } from "../relay/sentry-register";
import { DEFAULT_SENTRY_BASE_URL } from "../observability/sentry-client";
import { sentryOAuthTokenProvider } from "../observability/sentry-auth";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { buildErrorMonitorEnv } from "../workspace/env";
import { findSentryErrorMonitor, writeSentryErrorMonitor } from "../workspace/sentry-monitor";
import { workspaceConfigPath } from "../workspace/paths";
import { listSentryProjects } from "./sentry-integration-api";
import { authorizeSentry, sentryFailure } from "./worker-sentry-authorize";
import type {
  AuthorizedSentry,
  SentryAuthorizationOutcome,
  SentryAuthorizeOptions,
  SentryFailure,
} from "./worker-sentry-authorize";
import type { SentryMonitorReport } from "./worker-sentry-noninteractive";
import { defaultValidateSentry } from "./worker-sentry-setup";
import type { SentryValidationOptions } from "./worker-sentry-setup";

export interface SentryIntegrationOptions extends SentryAuthorizeOptions {
  repoName?: string;
  projects: string[];
  query?: string;
  /** A regional sentry.io URL; defaults to https://sentry.io. */
  baseUrl?: string;
  validateSentry?: (options: SentryValidationOptions) => Promise<number>;
}

export type SentryIntegrationResult =
  | { status: "connected"; monitors: SentryMonitorReport[]; warnings: string[] }
  /** Authorized, but no `--project` said what to watch. */
  | { status: "project_required"; organization: string; projects: string[] }
  | SentryAuthorizationOutcome;

/** Match answers such as `1,3` or `api, web` against the organization's projects. */
function pickProjects(answer: string, available: string[]): string[] | null {
  const picked = answer
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (/^\d+$/.test(part) ? available[Number(part) - 1] : part));
  return picked.length > 0 && picked.every((slug) => slug && available.includes(slug))
    ? [...new Set(picked as string[])]
    : null;
}

async function chooseProjects(
  organization: string,
  available: string[],
  options: SentryIntegrationOptions,
): Promise<string[] | SentryIntegrationResult> {
  if (options.projects.length > 0) {
    const unknown = options.projects.filter((slug) => !available.includes(slug));
    return unknown.length === 0
      ? options.projects
      : sentryFailure(
          "unknown_project",
          `No project ${unknown.join(", ")} in "${organization}". Projects: ${available.join(", ")}.`,
        );
  }
  const { prompt, log } = options;
  if (!prompt) return { status: "project_required", organization, projects: available };
  log(`Projects in "${organization}":`);
  available.forEach((slug, index) => log(`   ${index + 1}. ${slug}`));
  const answer = await prompt("Projects to watch (numbers or slugs, comma-separated): ");
  return (
    pickProjects(answer, available) ??
    sentryFailure("unknown_project", "Pick at least one of the listed projects.")
  );
}

async function chooseRepo(
  config: WorkspaceConfig,
  options: SentryIntegrationOptions,
): Promise<string | SentryFailure> {
  const names = config.repos.map((repo) => repo.name);
  let repo = options.repoName ?? (names.length === 1 ? names[0] : undefined);
  if (!repo && options.prompt) {
    options.log(`   Workspace repositories: ${names.join(", ")}`);
    repo = (await options.prompt("Repository for these Sentry projects: ")).trim();
  }
  if (!repo) {
    return sentryFailure(
      "repo_required",
      `Several repositories are configured; pass --repo <name> (${names.join(", ")}).`,
      ["--repo"],
    );
  }
  return names.includes(repo) ? repo : unknownRepo(repo, names);
}

function unknownRepo(repo: string, names: string[]): SentryFailure {
  return sentryFailure(
    "unknown_repo",
    `Workspace repository "${repo}" does not exist. Repositories: ${names.join(", ")}.`,
  );
}

/** Monitors whose explicit `SENTRY_AUTH_TOKEN` wins over the integration. */
function explicitTokenWarnings(workspaceDir: string, ids: string[]): string[] {
  const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  return config.errorMonitors
    .filter((monitor) => ids.includes(monitor.id))
    .filter((monitor) => {
      const repo = config.repos.find((entry) => entry.name === monitor.repo);
      const team = config.teams.find((entry) => entry.name === monitor.team);
      return repo && buildErrorMonitorEnv(monitor, repo, team, workspaceDir).SENTRY_AUTH_TOKEN;
    })
    .map(
      (monitor) =>
        `Monitor "${monitor.id}" has SENTRY_AUTH_TOKEN set, which takes precedence over the ` +
        "integration. Remove it to use the integration.",
    );
}

interface MonitorPlan {
  organization: string;
  projects: string[];
  repo: string;
  query?: string;
}

/** Check every project can be read, then write the monitors. */
async function writeMonitors(
  plan: MonitorPlan,
  options: SentryIntegrationOptions,
): Promise<SentryIntegrationResult> {
  const { workspaceDir, fetchImpl } = options;
  const { organization, repo, query } = plan;
  const baseUrl = (options.baseUrl?.trim() || DEFAULT_SENTRY_BASE_URL).replace(/\/+$/, "");
  const getToken = sentryOAuthTokenProvider(organization, workspaceDir, {
    relayUrl: options.relayUrl,
    fetchImpl,
  });
  const validate = options.validateSentry ?? defaultValidateSentry;
  const counts = new Map<string, number>();
  for (const project of plan.projects) {
    try {
      const authToken = await getToken();
      counts.set(project, await validate({ authToken, organization, project, baseUrl, query }));
    } catch (error) {
      return sentryFailure(
        "sentry_validation_failed",
        `Could not read ${organization}/${project}: ${(error as Error).message}. No monitor was written.`,
      );
    }
  }

  const monitors: SentryMonitorReport[] = [];
  const warnings: string[] = [];
  try {
    for (const project of plan.projects) {
      const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
      const input = { organization, project, repo, baseUrl, query };
      const found = findSentryErrorMonitor(config, input);
      if (found && query && query !== found.query) {
        warnings.push(
          `Monitor "${found.id}" keeps its existing query; edit [[error_monitors]] in workspace.toml to change it.`,
        );
      }
      const written = found ? undefined : writeSentryErrorMonitor(workspaceDir, input);
      monitors.push({
        id: found?.id ?? written!.id,
        organization,
        project,
        repo,
        baseUrl,
        ...(found?.envFile ? { envFile: found.envFile } : {}),
        action: written?.added ? "added" : "unchanged",
        unresolvedIssues: counts.get(project) ?? 0,
      });
    }
  } catch (error) {
    return sentryFailure("write_failed", (error as Error).message);
  }
  warnings.push(
    ...explicitTokenWarnings(
      workspaceDir,
      monitors.map((monitor) => monitor.id),
    ),
  );
  return { status: "connected", monitors, warnings };
}

/**
 * Bind the installation to this workspace at the relay, so issue events arrive
 * at once. An installation the relay already bound during this run's exchange
 * needs no call. A saved one is registered again, which repairs one connected
 * before registration existed. Failure keeps the credential: polling still works.
 *
 * @returns A warning for the person, or undefined once registered
 */
async function registerWithRelay(
  { installation, registered }: AuthorizedSentry,
  options: SentryIntegrationOptions,
): Promise<string | undefined> {
  try {
    if (!registered) {
      await registerSentryApp(installation, {
        workingDir: options.workspaceDir,
        relayUrl: options.relayUrl,
        accessToken: await options.getAccessToken(),
        takeover: options.takeover,
        fetchImpl: options.fetchImpl,
      });
    }
    options.log("✅ Sentry events are registered with the relay; issues are picked up at once.");
    return undefined;
  } catch (error) {
    return (
      `Sentry instant events are off: ${(error as Error).message}. The connection still works ` +
      "by polling; run `devintern worker connect sentry` again to retry."
    );
  }
}

/** Authorize the integration (when needed) and add monitors for the chosen projects. */
export async function runSentryIntegrationSetup(
  options: SentryIntegrationOptions,
): Promise<SentryIntegrationResult> {
  let config: WorkspaceConfig;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(options.workspaceDir));
  } catch (error) {
    return sentryFailure("write_failed", (error as Error).message);
  }
  // A typo must not cost the person an install.
  const names = config.repos.map((repo) => repo.name);
  if (options.repoName && !names.includes(options.repoName)) {
    return unknownRepo(options.repoName, names);
  }

  const authorized = await authorizeSentry(options);
  if ("status" in authorized) return authorized;
  const { installation } = authorized;
  // Before the projects are chosen, so a run that stops for `--project` still routes events.
  const registrationWarning = await registerWithRelay(authorized, options);
  const result = await addMonitors(installation.orgSlug, config, options);
  if (registrationWarning) {
    if (result.status === "connected") result.warnings.push(registrationWarning);
    else options.log(`⚠️  ${registrationWarning}`);
  }
  // The claim code and the pending approval are spent, so rerunning with them can fail.
  if (result.status !== "failed" || !(options.claim || options.resume)) return result;
  return {
    ...result,
    error:
      `${result.error} The authorization is saved; run again with ` +
      `--org ${installation.orgSlug} and without ${options.claim ? "--claim" : "--status"}.`,
  };
}

/** Choose projects and a repository for an authorized organization, then write the monitors. */
async function addMonitors(
  organization: string,
  config: WorkspaceConfig,
  options: SentryIntegrationOptions,
): Promise<SentryIntegrationResult> {
  if (options.organization && options.organization.toLowerCase() !== organization.toLowerCase()) {
    return sentryFailure(
      "sentry_org_mismatch",
      `The integration was installed in "${organization}", not "${options.organization}". ` +
        `Its tokens are saved; run again with --org ${organization}.`,
    );
  }

  let available: string[];
  try {
    const getToken = sentryOAuthTokenProvider(organization, options.workspaceDir, {
      relayUrl: options.relayUrl,
      fetchImpl: options.fetchImpl,
    });
    available = await listSentryProjects(organization, await getToken(), {
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
    });
  } catch (error) {
    return sentryFailure("sentry_projects_failed", (error as Error).message);
  }
  if (available.length === 0) {
    return sentryFailure(
      "sentry_no_projects",
      `"${organization}" has no Sentry projects to watch.`,
    );
  }
  const projects = await chooseProjects(organization, available, options);
  if (!Array.isArray(projects)) return projects;
  const repo = await chooseRepo(config, options);
  if (typeof repo !== "string") return repo;
  const query =
    options.query ??
    (options.prompt
      ? (
          await options.prompt("Sentry search filter (optional, e.g. environment:production): ")
        ).trim() || undefined
      : undefined);
  return writeMonitors({ organization, projects, repo, query }, options);
}

/** Print a finished integration setup. */
export function logSentryMonitors(
  result: Extract<SentryIntegrationResult, { status: "connected" }>,
  log: (message: string) => void,
): void {
  for (const monitor of result.monitors) {
    log(
      `✅ Sentry ${monitor.organization}/${monitor.project}: monitor "${monitor.id}" ${monitor.action} ` +
        `(${monitor.unresolvedIssues} unresolved issue(s) currently match).`,
    );
  }
  for (const warning of result.warnings) log(`⚠️  ${warning}`);
  log("   Restart a running worker so it polls these monitors.");
}
