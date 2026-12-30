/**
 * `devintern worker connect sentry --disconnect`: tell the relay to drop one
 * organization's installation, then delete its saved tokens. The relay call
 * comes first, so a failure leaves the entry in place for a retry. It never
 * prompts, and leaves workspace.toml and auth tokens alone.
 */

import { shellQuote } from "../account/worker-pilot";
import { resolveSentryAuth } from "../observability/sentry-auth";
import { sentryStoreTokenCommand } from "../observability/sentry-credential-check";
import {
  loadSentryInstallations,
  removeSentryInstallation,
} from "../observability/sentry-oauth-store";
import type { SentryInstallation } from "../observability/sentry-oauth-store";
import { refreshRelayUrl } from "../relay/oauth-relay-common";
import { disconnectSentryApp } from "../relay/sentry-disconnect";
import {
  clearPendingSentryAuthorization,
  loadPendingSentryAuthorization,
} from "../relay/sentry-oauth";
import { forgetSentryRegistration } from "../relay/sentry-register";
import { resolveRelayUrl } from "../relay/state";
import type { SentryErrorMonitorConfig } from "../workspace/config";
import { buildErrorMonitorEnv } from "../workspace/env";
import { hasSavedMonitorToken } from "../workspace/error-monitor-file";
import { polledErrorMonitors } from "../workspace/worker-mode";
import { failMonitorConnect, requireMonitorSignIn } from "./worker-connect-monitor";
import type { MonitorConnectContext } from "./worker-connect-monitor";

/** The entry `--org` names, or the only one there is; otherwise the exit code of a failure. */
function chooseInstallation(
  context: MonitorConnectContext,
  installations: SentryInstallation[],
): SentryInstallation | number {
  const { organization, json } = context.parsed;
  const connected = installations.map((entry) => entry.orgSlug).join(", ");
  if (organization !== undefined) {
    const wanted = organization.toLowerCase();
    return (
      installations.find((entry) => entry.orgSlug.toLowerCase() === wanted) ??
      failMonitorConnect(context, {
        code: "unknown_org",
        error: `No Sentry connection for organization "${organization}". Connected: ${connected}.`,
      })
    );
  }
  if (installations.length === 1) return installations[0]!;
  return failMonitorConnect(context, {
    code: "org_required",
    error:
      `Several Sentry organizations are connected (${connected}); nothing was removed. Choose one: ` +
      `\`devintern worker connect sentry --disconnect --org <slug>${json ? " --json" : ""}${context.workspaceSuffix}\`.`,
    missing: ["--org"],
  });
}

/** Drop what the installations share, once none is left; true when an unfinished install was cleared. */
function clearSharedState(workspaceDir: string): boolean {
  if (loadSentryInstallations(workspaceDir).length > 0) return false;
  forgetSentryRegistration(workspaceDir);
  const pending = loadPendingSentryAuthorization(workspaceDir);
  if (pending) clearPendingSentryAuthorization(workspaceDir, pending.state);
  return pending !== null;
}

/** Monitors the worker polls that use this organization's connection unless a token is set. */
function monitorsOf(context: MonitorConnectContext, orgSlug: string): SentryErrorMonitorConfig[] {
  return polledErrorMonitors(context.config)
    .filter((monitor) => monitor.provider === "sentry")
    .filter((monitor) => {
      const sameOrg = monitor.organization.toLowerCase() === orgSlug.toLowerCase();
      // An empty env leaves the integration as the only credential that can match.
      return sameOrg && resolveSentryAuth(monitor, {}, context.workspaceDir) !== null;
    });
}

/** What the removal means for the monitors that could use the connection. */
function monitorWarnings(
  context: MonitorConnectContext,
  monitors: SentryErrorMonitorConfig[],
  reconnect: string,
): string[] {
  const { config, workspaceDir, deps } = context;
  const name = (monitor: SentryErrorMonitorConfig) =>
    `"${monitor.id}" (${monitor.organization}/${monitor.project})`;
  const without: string[] = [];
  const warnings: string[] = [];
  for (const monitor of monitors) {
    const repo = config.repos.find((entry) => entry.name === monitor.repo);
    const team = config.teams.find((entry) => entry.name === monitor.team);
    if (!repo) continue;
    const env = buildErrorMonitorEnv(monitor, repo, team, workspaceDir, {
      processEnv: deps.env ?? process.env,
    });
    if (!resolveSentryAuth(monitor, env, workspaceDir)) {
      without.push(name(monitor));
    } else if (!hasSavedMonitorToken(config, monitor, "SENTRY_AUTH_TOKEN", workspaceDir)) {
      warnings.push(
        `Monitor ${name(monitor)} now depends on the SENTRY_AUTH_TOKEN of this shell; a worker ` +
          "started elsewhere, for example as a service, has no credential for it. To save the " +
          `token, run \`${sentryStoreTokenCommand(monitor, workspaceDir)}\` in this shell.`,
      );
    }
  }
  if (without.length > 0) {
    warnings.unshift(
      `Monitors without a Sentry credential now: ${without.join(", ")}. Connect again with ` +
        `\`${reconnect}\`, add a SENTRY_AUTH_TOKEN for them, or remove their ` +
        "[[error_monitors]] entries from workspace.toml (or set enabled = false).",
    );
  }
  return warnings;
}

function reportDisconnected(context: MonitorConnectContext, warnings: string[]): number {
  for (const warning of warnings) console.log(`⚠️  ${warning}`);
  context.deps.sink?.docs.push({
    target: "sentry",
    result: "disconnected",
    ...(warnings.length > 0 ? { warnings } : {}),
  });
  return 0;
}

/**
 * Remove one organization's connection from the relay and this workspace.
 *
 * @param getAccessToken - The DevIntern session; rejects when nobody is signed in
 * @returns Process exit code
 */
export async function disconnectSentry(
  context: MonitorConnectContext,
  getAccessToken: () => Promise<string>,
): Promise<number> {
  const { workspaceDir, deps, workspaceSuffix } = context;
  const installations = loadSentryInstallations(workspaceDir);
  if (installations.length === 0) {
    console.log(
      clearSharedState(workspaceDir)
        ? "✅ Cleared the unfinished Sentry install; no Sentry organization was connected."
        : "ℹ️  No Sentry integration connection to remove for this workspace.",
    );
    return reportDisconnected(context, []);
  }
  const chosen = chooseInstallation(context, installations);
  if (typeof chosen === "number") return chosen;
  const { orgSlug } = chosen;

  let accessToken: string;
  try {
    accessToken = await getAccessToken();
  } catch (error) {
    const reason = (error as Error).message;
    return requireMonitorSignIn(context, {
      error: reason,
      message:
        `Disconnecting Sentry needs your DevIntern sign-in: ${reason}\n` +
        `   Nothing was removed. Run \`devintern worker login${workspaceSuffix}\`, then try again.`,
    });
  }

  const monitors = monitorsOf(context, orgSlug);
  // The relay this workspace is paired with holds the registration.
  const relayUrl = refreshRelayUrl(workspaceDir, deps.relayUrl) ?? resolveRelayUrl();
  let removed = true;
  let relayDone = false;
  try {
    await removeSentryInstallation(workspaceDir, chosen, async ({ installationId }) => {
      removed = await disconnectSentryApp(installationId, {
        accessToken,
        relayUrl,
        fetchImpl: deps.fetchImpl,
      });
      relayDone = true;
    });
    clearSharedState(workspaceDir);
  } catch (error) {
    const reason = (error as Error).message.replace(/([^.?!])$/, "$1.");
    return failMonitorConnect(context, {
      code: "sentry_disconnect_failed",
      error:
        `Could not disconnect Sentry organization "${orgSlug}": ${reason} ` +
        (relayDone
          ? "The relay's connection is gone, but local files could not be updated; run the command again."
          : "The saved connection was kept; run the command again to retry."),
    });
  }

  console.log(
    `✅ Disconnected Sentry organization "${orgSlug}"; its saved tokens were deleted.` +
      (removed ? "" : " The relay had nothing registered for it."),
  );
  console.log(
    "   The integration is still installed in Sentry. To revoke its access fully, uninstall it " +
      "in the organization's integration settings: " +
      `https://sentry.io/settings/${encodeURIComponent(orgSlug)}/integrations/`,
  );
  console.log(
    "   Other workspaces and machines on this DevIntern account that use this Sentry " +
      "organization lose the connection too.",
  );
  const reconnect = `devintern worker connect sentry --org ${shellQuote(orgSlug)}${workspaceSuffix}`;
  console.log(`   Connect again with \`${reconnect}\`.`);
  return reportDisconnected(context, monitorWarnings(context, monitors, reconnect));
}
