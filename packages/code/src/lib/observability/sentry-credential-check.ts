/** `Sentry credentials` rows of `devintern worker doctor`, one per enabled monitor. */

import { workspaceFlagFor } from "../account/worker-pilot";
import type { ErrorMonitorConfig, WorkspaceConfig } from "../workspace/config";
import { buildErrorMonitorEnv } from "../workspace/env";
import { workspaceConfigPath } from "../workspace/paths";
import { polledErrorMonitors } from "../workspace/worker-mode";
import type { ReadinessCheck } from "./readiness";
import { resolveSentryAuth } from "./sentry-auth";

const ROW = { id: "sentry-credentials", label: "Sentry credentials" } as const;

function monitorCheck(
  monitor: ErrorMonitorConfig,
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
  const command = `devintern worker connect sentry${workspaceFlagFor(workspaceConfigPath(workspaceDir))}`;
  const message = auth ? "Install the Sentry integration again" : "Connect Sentry";
  return {
    ...ROW,
    status: "fail",
    detail: auth
      ? `${name}: ${integration}, needs re-authorization`
      : `${name}: no SENTRY_AUTH_TOKEN and no integration for organization ${monitor.organization}`,
    hint: `${message}: \`${command}\`${auth ? "" : ", or set SENTRY_AUTH_TOKEN"}`,
    nextStep: { id: "sentry_authorize", message, command },
  };
}

/** Which credential each enabled Sentry monitor uses, without calling Sentry. */
export function sentryCredentialChecks(
  config: WorkspaceConfig,
  workspaceDir: string,
): ReadinessCheck[] {
  // Only what the worker polls: automations-only mode has no error monitors.
  return polledErrorMonitors(config)
    .filter((monitor) => config.repos.some((repo) => repo.name === monitor.repo))
    .map((monitor) => monitorCheck(monitor, config, workspaceDir));
}
