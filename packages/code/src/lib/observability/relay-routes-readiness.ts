/**
 * `worker doctor` "Relay routes" rows: every integration connected here through
 * the relay needs a registration on the relay, or the relay drops its webhooks
 * (and polling hides that). Compares local state against one `GET /v1/status`.
 */

import { hasGitHubCredential } from "../code-host/github/auth";
import {
  loadJiraOAuthCredential,
  loadLinearOAuthCredential,
  resolveJiraAuth,
  resolveLinearAuth,
} from "@devintern/task-trackers";

import { shellQuote, workspaceFlagFor } from "../account/worker-pilot";
import { fetchRelayStatus, loadRelayState, verifiedGitHubRelayRepositories } from "../relay/state";
import type { RelayConnectState, RelayRegistration, RelayStatusResponse } from "../relay/state";
import { gitHubSlugFromRemote } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { buildFleetEventEnv } from "../workspace/env";
import { workspaceConfigPath } from "../workspace/paths";
import { isAutomationsOnly, polledErrorMonitors } from "../workspace/worker-mode";
import { polledSources, withTimeout } from "./polled-sources";
import type { PolledSource } from "./polled-sources";
import type { ReadinessCheck } from "./readiness";
import { relayExpectedRepos } from "./relay-readiness";
import { loadSentryInstallations } from "./sentry-oauth-store";

type Env = Record<string, string | undefined>;

const BASE = { id: "relay-routes", label: "Relay routes" } as const;

/** Doctor should not sit on an unresponsive relay for the full probe timeout. */
const MAX_STATUS_TIMEOUT_MS = 10_000;

export type FetchRelayStatus = (options: {
  relayToken: string;
  relayUrl: string;
}) => Promise<RelayStatusResponse>;

/** One route the relay should hold for something connected in this workspace. */
interface ExpectedRoute {
  /** What the person connected, e.g. `Sentry integration for "acme"`. */
  name: string;
  /** Arguments after `devintern worker connect`. */
  connectArgs: string;
  /** Whether the worker still picks this work up by polling without the route. */
  polled: boolean;
  matches: (registration: RelayRegistration) => boolean;
  /** Matchers to use instead when the status has no registration `shape` recognizes. */
  fallback?: {
    shape: (registration: RelayRegistration) => boolean;
    matches: (registration: RelayRegistration) => boolean;
  };
}

function sameTeam(registrationTeam: string | undefined, team: string | undefined): boolean {
  return (registrationTeam ?? "") === (team ?? "");
}

function matchesSource(source: string, team?: string): ExpectedRoute["matches"] {
  return (registration) =>
    registration.kind === "source" &&
    ((registration.key === source && sameTeam(registration.team, team)) ||
      // Transitional compound-key representation of a team-scoped source.
      (team !== undefined && registration.key === `${source}:${team}`));
}

/**
 * Matchers for an app connection. The app route is a `<source>-app` registration
 * keyed by the provider's id, but relays also report app connections as a plain
 * `source` row (see `sourceKey` in `relay/sentry-register.ts`). That row carries
 * no id, so it only counts while the relay reports no app rows for the provider.
 */
function appMatchers(
  source: string,
  id: string,
  sourceRow: ExpectedRoute["matches"],
): Pick<ExpectedRoute, "matches" | "fallback"> {
  const app = `${source}-app`;
  const wanted = id.toLowerCase();
  const shape: ExpectedRoute["matches"] = (registration) =>
    (registration.kind as string) === app || registration.key.toLowerCase().startsWith(`${app}:`);
  return {
    matches: (registration) => {
      const key = registration.key.toLowerCase();
      if (key === `${app}:${wanted}`) return true;
      return (registration.kind as string) === app && key === wanted;
    },
    fallback: { shape, matches: sourceRow },
  };
}

interface RouteContext {
  config: WorkspaceConfig;
  workspaceDir: string;
  state: RelayConnectState;
  sources: PolledSource[];
}

function sentryRoutes(ctx: RouteContext): ExpectedRoute[] {
  const monitors = polledErrorMonitors(ctx.config);
  return loadSentryInstallations(ctx.workspaceDir)
    .filter((installation) => !installation.needsReauth)
    .map((installation) => ({
      name: `Sentry integration for "${installation.orgSlug}"`,
      connectArgs: `sentry --org ${shellQuote(installation.orgSlug)}`,
      polled: monitors.some(
        (monitor) =>
          monitor.provider === "sentry" &&
          monitor.organization.toLowerCase() === installation.orgSlug.toLowerCase(),
      ),
      // Installations are stored per workspace, so a source row of any team counts.
      ...appMatchers(
        "sentry",
        installation.installationId,
        (registration) => registration.kind === "source" && /^sentry/.test(registration.key),
      ),
    }));
}

/** Team scopes that may hold their own OAuth credential for `tracker`. */
function credentialScopes(ctx: RouteContext, tracker: string): Array<string | undefined> {
  return [
    undefined,
    ...ctx.config.teams.filter((team) => team.tracker === tracker).map((team) => team.name),
  ];
}

function linearRoutes(ctx: RouteContext): ExpectedRoute[] {
  return credentialScopes(ctx, "linear").flatMap((team) => {
    const credential = readCredential(() =>
      loadLinearOAuthCredential({ workspaceDir: ctx.workspaceDir, team }),
    );
    if (!credential || credential.needsReauth) return [];
    return [
      {
        name: `Linear organization "${credential.organizationName}"${teamSuffix(team)}`,
        connectArgs: `linear${teamFlag(team)}`,
        polled: ctx.sources.some((source) => {
          if (source.tracker !== "linear") return false;
          const auth = resolveLinearAuth(source.env);
          return (
            auth?.kind === "oauth" && auth.credential.organizationId === credential.organizationId
          );
        }),
        ...appMatchers("linear", credential.organizationId, matchesSource("linear", team)),
      },
    ];
  });
}

function jiraRoutes(ctx: RouteContext): ExpectedRoute[] {
  return credentialScopes(ctx, "jira").flatMap((team) => {
    const credential = readCredential(() =>
      loadJiraOAuthCredential({ workspaceDir: ctx.workspaceDir, team }),
    );
    if (!credential || credential.needsReauth) return [];
    return [
      {
        name: `Jira site "${credential.siteName}"${teamSuffix(team)}`,
        connectArgs: `jira${teamFlag(team)}`,
        polled: ctx.sources.some((source) => {
          if (source.tracker !== "jira") return false;
          const auth = resolveJiraAuth(source.env);
          return auth?.kind === "oauth" && auth.credential.cloudId === credential.cloudId;
        }),
        ...appMatchers("jira", credential.cloudId, matchesSource("jira", team)),
      },
    ];
  });
}

/** A credential file that cannot be read is another check's problem, not a missing route. */
function readCredential<T>(load: () => T | null): T | null {
  try {
    return load();
  } catch {
    return null;
  }
}

function teamFlag(team: string | undefined): string {
  return team ? ` --team ${shellQuote(team)}` : "";
}

function teamSuffix(team: string | undefined): string {
  return team ? ` (team ${team})` : "";
}

/** Extra `worker connect` flag that selects the token-based flow of a source. */
const TOKEN_FLAGS: Record<string, string> = { linear: " --api-key", jira: " --api-token" };

function hasOAuthCredential(ctx: RouteContext, source: string, team: string | undefined): boolean {
  const options = { workspaceDir: ctx.workspaceDir, team };
  if (source === "linear") return readCredential(() => loadLinearOAuthCredential(options)) !== null;
  if (source === "jira") return readCredential(() => loadJiraOAuthCredential(options)) !== null;
  return false;
}

/**
 * Sources this workspace registered with a token or ingest URL. A source and
 * team with an OAuth connection is covered by its app route instead, or by the
 * credential checks while that connection needs reauthorization.
 */
function tokenSourceRoutes(ctx: RouteContext, appRoutes: ExpectedRoute[]): ExpectedRoute[] {
  return (ctx.state.sources ?? []).flatMap(({ source, team }) => {
    if (/^sentry/.test(source)) return [];
    if (appRoutes.some((route) => route.connectArgs === `${source}${teamFlag(team)}`)) return [];
    if (hasOAuthCredential(ctx, source, team)) return [];
    return [
      {
        name: `${source} webhook${teamSuffix(team)}`,
        connectArgs: `${source}${teamFlag(team)}${TOKEN_FLAGS[source] ?? ""}`,
        polled: ctx.sources.some(
          (polled) => polled.tracker === source && (!team || polled.team?.name === team),
        ),
        matches: matchesSource(source, team),
      },
    ];
  });
}

function gitLabRoutes(ctx: RouteContext): ExpectedRoute[] {
  return (ctx.state.gitlabRepositories ?? []).map((project) => {
    const path = project.projectPath.toLowerCase();
    const instance = project.instanceUrl.replace(/\/+$/, "");
    return {
      name: `GitLab project ${project.projectPath}`,
      connectArgs: "gitlab",
      polled: ctx.config.repos.some((repo) =>
        repo.remote
          .toLowerCase()
          .replace(/\.git\/?$/, "")
          .endsWith(path),
      ),
      matches: (registration) =>
        registration.kind === "code-host" &&
        (registration.registrationId === project.registrationId ||
          registration.key.toLowerCase() ===
            `gitlab:${instance}:${project.projectId}`.toLowerCase()),
    };
  });
}

/** The worker's review and mention sweeps need a token; a paired workspace never uses App credentials. */
function canPollGitHub(ctx: RouteContext, slug: string): boolean {
  const repo = ctx.config.repos.find(
    (entry) =>
      (entry.env.GITHUB_REPO ?? gitHubSlugFromRemote(entry.remote))?.toLowerCase() === slug,
  );
  if (!repo) return false;
  try {
    return hasGitHubCredential(buildFleetEventEnv(ctx.config, repo, ctx.workspaceDir));
  } catch {
    // An unreadable env file is reported by the config checks; do not claim polling.
    return false;
  }
}

function gitHubRoutes(ctx: RouteContext): ExpectedRoute[] {
  // Unpaired repositories are the Relay row's finding; this is for paired ones.
  const paired = new Set(verifiedGitHubRelayRepositories(ctx.state).map((entry) => entry.repo));
  return relayExpectedRepos(ctx.config)
    .filter((repo) => paired.has(repo))
    .map((repo) => ({
      name: `GitHub repository ${repo}`,
      connectArgs: "github",
      polled: canPollGitHub(ctx, repo),
      matches: (registration) =>
        registration.kind === "repo" && registration.key.toLowerCase() === repo,
    }));
}

function expectedRoutes(ctx: RouteContext): ExpectedRoute[] {
  const appRoutes = [...linearRoutes(ctx), ...jiraRoutes(ctx)];
  return [
    ...gitHubRoutes(ctx),
    ...gitLabRoutes(ctx),
    ...sentryRoutes(ctx),
    ...appRoutes,
    ...tokenSourceRoutes(ctx, appRoutes),
  ];
}

function missingRouteCheck(route: ExpectedRoute, flags: string): ReadinessCheck {
  const command = `devintern worker connect ${route.connectArgs}${flags}`;
  return {
    ...BASE,
    status: route.polled ? "warn" : "fail",
    detail: `${route.name}: the relay has no route for it, so its events are dropped${
      route.polled ? " (polling still picks up work)" : ""
    }`,
    hint: `run \`${command}\` to register it`,
    ...(route.polled
      ? {}
      : {
          nextStep: {
            id: "relay-register-route",
            message: `Register ${route.name} with the relay`,
            command,
          },
        }),
  };
}

function otherWorkerCheck(
  route: ExpectedRoute,
  owner: RelayRegistration,
  flags: string,
): ReadinessCheck {
  return {
    ...BASE,
    status: "warn",
    detail: `${route.name}: served by worker "${owner.ownerLabel ?? owner.ownerWorkerId}" (this worker does not receive its events)`,
    hint: `Stop the other worker, or move the route here: \`devintern worker connect ${route.connectArgs}${flags} --takeover\``,
  };
}

function compareRoutes(
  routes: ExpectedRoute[],
  status: RelayStatusResponse,
  workerId: string | undefined,
  flags: string,
): ReadinessCheck[] {
  if (routes.length === 0) return [];
  const checks: ReadinessCheck[] = [];
  for (const route of routes) {
    const { fallback } = route;
    const matches =
      fallback && !status.registrations.some(fallback.shape) ? fallback.matches : route.matches;
    const held = status.registrations.filter(matches);
    if (held.length === 0) {
      checks.push(missingRouteCheck(route, flags));
      continue;
    }
    // Unowned routes are delivered account-wide; without an identity of our own
    // there is nothing to compare an owner against.
    if (!workerId || held.some((entry) => !entry.ownerWorkerId || entry.ownerWorkerId === workerId))
      continue;
    checks.push(otherWorkerCheck(route, held[0]!, flags));
  }
  if (checks.length > 0) return checks;
  const noun = routes.length === 1 ? "integration" : "integrations";
  return [{ ...BASE, status: "ok", detail: `registered for ${routes.length} connected ${noun}` }];
}

/**
 * Check the relay's registrations against what this workspace connected.
 *
 * @returns No rows when there is nothing to compare: not paired, automations
 *   only, or the relay could not be asked (the Relay row stands on its own)
 */
export async function relayRouteChecks(options: {
  config: WorkspaceConfig | undefined;
  workspaceDir: string;
  processEnv: Env;
  timeoutMs: number;
  fetchStatus?: FetchRelayStatus;
  /** Free for public repositories: the relay serves no GitLab project. */
  withoutGitLab?: boolean;
}): Promise<ReadinessCheck[]> {
  const { config, workspaceDir } = options;
  if (!config || isAutomationsOnly(config)) return [];
  const stored = loadRelayState(workspaceDir);
  if (!stored?.relayToken) return [];
  const state = options.withoutGitLab ? { ...stored, gitlabRepositories: [] } : stored;

  const timeoutMs = Math.min(options.timeoutMs, MAX_STATUS_TIMEOUT_MS);
  const fetchStatus: FetchRelayStatus =
    options.fetchStatus ??
    ((request) =>
      fetchRelayStatus({
        ...request,
        fetchImpl: ((input: string, init?: RequestInit) =>
          fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) })) as typeof fetch,
      }));
  let status: RelayStatusResponse;
  try {
    status = await withTimeout(
      fetchStatus({ relayToken: stored.relayToken!, relayUrl: state.relayUrl }),
      timeoutMs,
      "relay status",
    );
  } catch {
    return [];
  }
  if (!Array.isArray(status?.registrations)) return [];
  const registrations = status.registrations.filter((entry) => typeof entry?.key === "string");

  let sources: PolledSource[] = [];
  try {
    sources = polledSources(config, workspaceDir, options.processEnv);
  } catch {
    // An unreadable env file is reported by the config checks; treat as not polled.
  }
  const routes = expectedRoutes({ config, workspaceDir, state, sources });
  return compareRoutes(
    routes,
    { ...status, registrations },
    status.worker?.workerId ?? state.worker?.workerId,
    workspaceFlagFor(workspaceConfigPath(workspaceDir)),
  );
}
