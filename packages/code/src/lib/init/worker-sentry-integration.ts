/**
 * Connecting Sentry through the DevIntern integration: install it in the
 * browser, trade the claim code the relay shows for tokens, then write one
 * `[[error_monitors]]` entry per chosen project, pinned to a repository. Shared
 * by `worker connect sentry` and the `worker init` Sentry step.
 */

import { canOpenBrowser, openBrowser } from "@devintern/auth";

import { DEFAULT_SENTRY_BASE_URL } from "../observability/sentry-client";
import { sentryOAuthTokenProvider } from "../observability/sentry-auth";
import {
  findSentryInstallation,
  loadSentryInstallations,
  saveSentryInstallation,
  sentryCredentialPath,
} from "../observability/sentry-oauth-store";
import type { SentryInstallation } from "../observability/sentry-oauth-store";
import { exchangeSentryClaim } from "../relay/sentry-oauth-token";
import { sentryInstallUrl } from "../relay/sentry-integration-availability";
import { ensureRelayToken, loadRelayState } from "../relay/state";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { buildErrorMonitorEnv } from "../workspace/env";
import { findSentryErrorMonitor, writeSentryErrorMonitor } from "../workspace/init";
import { workspaceConfigPath } from "../workspace/paths";
import { listSentryProjects, verifySentryInstallation } from "./sentry-integration-api";
import type { SentryMonitorReport } from "./worker-sentry-noninteractive";
import { defaultValidateSentry } from "./worker-sentry-setup";
import type { SentryValidationOptions } from "./worker-sentry-setup";

export interface SentryIntegrationOptions {
  workspaceDir: string;
  relayUrl: string;
  /** Integration slug from the relay's capabilities. */
  slug: string;
  /** The DevIntern session; rejects when nobody is signed in. */
  getAccessToken: () => Promise<string>;
  /** Set when a person can answer questions; without it only the flags are used. */
  prompt?: (question: string) => Promise<string>;
  log: (message: string) => void;
  repoName?: string;
  organization?: string;
  projects: string[];
  query?: string;
  /** A regional sentry.io URL; defaults to https://sentry.io. */
  baseUrl?: string;
  /** The one-time code shown after installing. */
  claim?: string;
  /** Print the install URL and stop. */
  noWait?: boolean;
  fetchImpl?: typeof fetch;
  validateSentry?: (options: SentryValidationOptions) => Promise<number>;
  /** Opens the install page (tests); defaults to the system browser when there is one. */
  openUrl?: (url: string) => Promise<void>;
}

export type SentryIntegrationResult =
  | { status: "connected"; monitors: SentryMonitorReport[]; warnings: string[] }
  /** A person has to install the integration and bring back the claim code. */
  | { status: "authorize"; installUrl: string }
  /** Authorized, but no `--project` said what to watch. */
  | { status: "project_required"; organization: string; projects: string[] }
  /** The person chose an auth token instead. */
  | { status: "use_token" }
  | { status: "not_signed_in"; error: string }
  | { status: "failed"; code: string; error: string; missing?: string[] };

type Failure = Extract<SentryIntegrationResult, { status: "failed" }>;

function failed(code: string, error: string, missing?: string[]): Failure {
  return { status: "failed", code, error, ...(missing ? { missing } : {}) };
}

async function signedInToken(
  options: SentryIntegrationOptions,
): Promise<string | Extract<SentryIntegrationResult, { status: "not_signed_in" }>> {
  try {
    return await options.getAccessToken();
  } catch (error) {
    return { status: "not_signed_in", error: (error as Error).message };
  }
}

/** Trade the claim code for tokens and save them at once: the code works only once. */
async function redeemClaim(
  claim: string,
  accessToken: string,
  options: SentryIntegrationOptions,
): Promise<SentryInstallation | Failure> {
  const { workspaceDir, relayUrl, fetchImpl } = options;
  let installation: SentryInstallation;
  try {
    // The relay pairing also records which relay later refreshes go to.
    await ensureRelayToken(accessToken, { workingDir: workspaceDir, relayUrl, fetchImpl });
    installation = await exchangeSentryClaim(claim, {
      accessToken,
      relayUrl,
      fetchImpl,
      workerId: loadRelayState(workspaceDir)?.worker?.workerId,
    });
  } catch (error) {
    return failed(
      "sentry_claim_failed",
      `${(error as Error).message}. A code works once and expires after 15 minutes; ` +
        "install the integration again for a new one.",
    );
  }
  await saveSentryInstallation(workspaceDir, installation);
  await verifySentryInstallation(installation, fetchImpl);
  options.log(
    `✅ Sentry integration authorized for "${installation.orgSlug}"; tokens stored in ` +
      `${sentryCredentialPath(workspaceDir)} (mode 0600).`,
  );
  return installation;
}

/** The saved installation to reuse: the one for `--org`, or the only one there is. */
function savedInstallation(options: SentryIntegrationOptions): SentryInstallation | undefined {
  const { workspaceDir, organization } = options;
  if (organization) {
    const found = findSentryInstallation(workspaceDir, organization);
    return found?.needsReauth ? undefined : found;
  }
  const usable = loadSentryInstallations(workspaceDir).filter((entry) => !entry.needsReauth);
  return usable.length === 1 ? usable[0] : undefined;
}

/** Reuse a saved installation, or walk through installing the integration. */
async function authorize(
  options: SentryIntegrationOptions,
): Promise<SentryInstallation | SentryIntegrationResult> {
  const { prompt, log } = options;
  const installUrl = sentryInstallUrl(options.slug);
  if (!options.claim && !options.noWait) {
    const saved = savedInstallation(options);
    if (saved) {
      log(`   Using the Sentry integration installed in "${saved.orgSlug}".`);
      return saved;
    }
  }
  const accessToken = await signedInToken(options);
  if (typeof accessToken !== "string") return accessToken;

  let claim = options.claim?.trim();
  if (!claim) {
    if (options.noWait || !prompt) return { status: "authorize", installUrl };
    log("Install the DevIntern integration in Sentry, then copy the code the page shows:");
    log(`   ${installUrl}`);
    if (options.openUrl || canOpenBrowser()) {
      await (options.openUrl ?? openBrowser)(installUrl).catch(() => {});
    }
    claim = (await prompt("Code from the page (Enter to use an auth token instead): ")).trim();
    if (!claim) return { status: "use_token" };
  }
  return redeemClaim(claim, accessToken, options);
}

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
      : failed(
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
    failed("unknown_project", "Pick at least one of the listed projects.")
  );
}

async function chooseRepo(
  config: WorkspaceConfig,
  options: SentryIntegrationOptions,
): Promise<string | Failure> {
  const names = config.repos.map((repo) => repo.name);
  let repo = options.repoName ?? (names.length === 1 ? names[0] : undefined);
  if (!repo && options.prompt) {
    options.log(`   Workspace repositories: ${names.join(", ")}`);
    repo = (await options.prompt("Repository for these Sentry projects: ")).trim();
  }
  if (!repo) {
    return failed(
      "repo_required",
      `Several repositories are configured; pass --repo <name> (${names.join(", ")}).`,
      ["--repo"],
    );
  }
  return names.includes(repo) ? repo : unknownRepo(repo, names);
}

function unknownRepo(repo: string, names: string[]): Failure {
  return failed(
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
      return failed(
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
    return failed("write_failed", (error as Error).message);
  }
  warnings.push(
    ...explicitTokenWarnings(
      workspaceDir,
      monitors.map((monitor) => monitor.id),
    ),
  );
  return { status: "connected", monitors, warnings };
}

/** Authorize the integration (when needed) and add monitors for the chosen projects. */
export async function runSentryIntegrationSetup(
  options: SentryIntegrationOptions,
): Promise<SentryIntegrationResult> {
  let config: WorkspaceConfig;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(options.workspaceDir));
  } catch (error) {
    return failed("write_failed", (error as Error).message);
  }
  // A typo must not cost the person an install.
  const names = config.repos.map((repo) => repo.name);
  if (options.repoName && !names.includes(options.repoName)) {
    return unknownRepo(options.repoName, names);
  }

  const installation = await authorize(options);
  if ("status" in installation) return installation;
  const organization = installation.orgSlug;
  if (options.organization && options.organization.toLowerCase() !== organization.toLowerCase()) {
    return failed(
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
    return failed("sentry_projects_failed", (error as Error).message);
  }
  if (available.length === 0) {
    return failed("sentry_no_projects", `"${organization}" has no Sentry projects to watch.`);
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
