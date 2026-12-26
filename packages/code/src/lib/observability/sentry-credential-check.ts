/** `Sentry credentials` rows of `devintern worker doctor`, one per enabled monitor. */

import { shellQuote, workspaceFlagFor } from "../account/worker-pilot";
import type { SentryErrorMonitorConfig, WorkspaceConfig } from "../workspace/config";
import { buildErrorMonitorEnv } from "../workspace/env";
import { workspaceConfigPath } from "../workspace/paths";
import { polledErrorMonitors } from "../workspace/worker-mode";
import type { ReadinessCheck } from "./readiness";
import { isSentryCloudUrl, resolveSentryAuth } from "./sentry-auth";
import { DEFAULT_SENTRY_BASE_URL } from "./sentry-client";
import { loadSentryInstallations } from "./sentry-oauth-store";

const ROW = { id: "sentry-credentials", label: "Sentry credentials" } as const;

/**
 * The step for a program without a terminal: start an integration install on
 * sentry.io; a self-hosted Sentry only takes an auth token. It names the
 * monitor's project and repository, so no follow-up has to ask for them.
 */
function authorizeStep(
  monitor: SentryErrorMonitorConfig,
  workspaceSuffix: string,
  reauth: boolean,
) {
  const cloud = isSentryCloudUrl(monitor.baseUrl);
  const baseUrl = monitor.baseUrl?.replace(/\/+$/, "");
  const url =
    baseUrl && baseUrl !== DEFAULT_SENTRY_BASE_URL ? ` --sentry-url ${shellQuote(baseUrl)}` : "";
  const selection =
    ` --org ${shellQuote(monitor.organization)} --project ${shellQuote(monitor.project)}` +
    ` --repo ${shellQuote(monitor.repo)}${url}`;
  const action = reauth ? "Install the Sentry integration again" : "Connect Sentry";
  return {
    id: "sentry_authorize",
    message: cloud
      ? `${action}. The command prints a url for a person to open and the command to finish`
      : "Set SENTRY_AUTH_TOKEN in the environment, then run the command to store it for this monitor",
    command: `devintern worker connect sentry${cloud ? " --no-wait" : " --yes"} --json${selection}${workspaceSuffix}`,
  };
}

function monitorCheck(
  monitor: SentryErrorMonitorConfig,
  config: WorkspaceConfig,
  workspaceDir: string,
): ReadinessCheck {
  const repo = config.repos.find((entry) => entry.name === monitor.repo)!;
  const team = config.teams.find((entry) => entry.name === monitor.team);
  const env = buildErrorMonitorEnv(monitor, repo, team, workspaceDir);
  const auth = resolveSentryAuth(monitor, env, workspaceDir);
  const name = `monitor ${monitor.id}`;
  if (auth?.kind === "api-token") {
    return { ...ROW, status: "ok", detail: `${name}: auth token (SENTRY_AUTH_TOKEN)` };
  }
  const integration = `integration (OAuth), organization ${monitor.organization}`;
  if (auth && !auth.installation.needsReauth) {
    const expiry = new Date(auth.installation.expiresAt).toISOString();
    return {
      ...ROW,
      status: "ok",
      detail: `${name}: ${integration}, access token expires ${expiry}`,
    };
  }
  // `--org` picks this organization when several are installed. Without any
  // installation it is left out: with it, the auth-token flow would not prompt.
  const usesIntegration =
    auth !== null ||
    (isSentryCloudUrl(monitor.baseUrl) && loadSentryInstallations(workspaceDir).length > 0);
  const org = usesIntegration ? ` --org ${shellQuote(monitor.organization)}` : "";
  const workspaceSuffix = workspaceFlagFor(workspaceConfigPath(workspaceDir));
  const interactive = `devintern worker connect sentry${org}${workspaceSuffix}`;
  const message = auth ? "Install the Sentry integration again" : "Connect Sentry";
  const reason = auth?.installation.reauthReason;
  return {
    ...ROW,
    status: "fail",
    detail: auth
      ? `${name}: ${integration}, needs re-authorization${reason ? `. ${reason}` : ""}`
      : `${name}: no SENTRY_AUTH_TOKEN and no integration for organization ${monitor.organization}`,
    hint: `${message}: \`${interactive}\`${auth ? "" : ", or set SENTRY_AUTH_TOKEN"}`,
    nextStep: authorizeStep(monitor, workspaceSuffix, auth !== null),
  };
}

/** Which credential each enabled Sentry monitor uses, without calling Sentry. */
export function sentryCredentialChecks(
  config: WorkspaceConfig,
  workspaceDir: string,
): ReadinessCheck[] {
  // Only what the worker polls: automations-only mode has no error monitors.
  return polledErrorMonitors(config)
    .filter((monitor) => monitor.provider === "sentry")
    .filter((monitor) => config.repos.some((repo) => repo.name === monitor.repo))
    .map((monitor) => monitorCheck(monitor, config, workspaceDir));
}
