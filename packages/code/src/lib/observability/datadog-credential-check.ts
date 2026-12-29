/** `Datadog credentials` rows of `devintern worker doctor`, one per enabled monitor. */

import { shellQuote, workspaceFlagFor } from "../account/worker-pilot";
import { SourceFetchError } from "../acquirers/source-fetch";
import type { SourceRequestTuning } from "../acquirers/source-request";
import type { DatadogErrorMonitorConfig, WorkspaceConfig } from "../workspace/config";
import { buildErrorMonitorEnv } from "../workspace/env";
import { hasSavedMonitorToken } from "../workspace/error-monitor-file";
import { workspaceConfigPath } from "../workspace/paths";
import { polledErrorMonitors } from "../workspace/worker-mode";
import { DATADOG_WINDOW_DAYS, DatadogClient } from "./datadog-client";
import type { ReadinessCheck } from "./readiness";
import { shellOnlyTokenCheck } from "./shell-only-token";

const ROW = { id: "datadog-credentials", label: "Datadog credentials" } as const;

interface DatadogCheckContext {
  config: WorkspaceConfig;
  workspaceDir: string;
  offline: boolean;
  timeoutMs: number;
  deps: { datadogRequests?: SourceRequestTuning };
}

/** `devintern worker connect datadog` for one monitor's site, service, and repository. */
export function datadogConnectCommand(
  monitor: Pick<DatadogErrorMonitorConfig, "site" | "service" | "repo" | "query">,
  flags: string,
  workspaceSuffix: string,
): string {
  const { site, service, repo, query } = monitor;
  return (
    `devintern worker connect datadog ${flags} --site ${site} --service ${shellQuote(service)}` +
    ` --repo ${shellQuote(repo)}` +
    // Tells apart monitors that watch one service with different queries.
    (query ? ` --query ${shellQuote(query)}` : "") +
    workspaceSuffix
  );
}

/** The step for a program without a terminal: store a token for a monitor that needs one. */
function connectStep(monitor: DatadogErrorMonitorConfig, workspaceDir: string) {
  return {
    id: "datadog_connect",
    message:
      "Set DATADOG_ACCESS_TOKEN in the environment to a Datadog access token with " +
      "error_tracking_read, then run the command to store it for this monitor",
    command: datadogConnectCommand(
      monitor,
      "--yes --json",
      workspaceFlagFor(workspaceConfigPath(workspaceDir)),
    ),
  };
}

/** What to do about a failed search, by the response it got. */
function failureHint(monitor: DatadogErrorMonitorConfig, error: unknown, connect: string): string {
  const status = error instanceof SourceFetchError ? error.httpStatus : undefined;
  if (status === 401) {
    // An inline token wins over the env file the command writes.
    const store = monitor.env?.DATADOG_ACCESS_TOKEN
      ? "set it in the monitor's inline env in workspace.toml"
      : `set DATADOG_ACCESS_TOKEN to it, and run \`${connect}\``;
    return `Create a new access token on ${monitor.site}, ${store}; the token is wrong, expired, revoked, or from another site`;
  }
  if (status === 403) return "Add the error_tracking_read scope to the token in Datadog";
  if (status === 400) return `Check \`query\` of monitor "${monitor.id}" in workspace.toml`;
  if (status === undefined) return `Check that this machine can reach https://api.${monitor.site}`;
  return "Datadog did not answer the search; rerun `devintern worker doctor` later";
}

async function monitorCheck(
  monitor: DatadogErrorMonitorConfig,
  ctx: DatadogCheckContext,
): Promise<ReadinessCheck> {
  const { config, workspaceDir } = ctx;
  const repo = config.repos.find((entry) => entry.name === monitor.repo)!;
  const team = config.teams.find((entry) => entry.name === monitor.team);
  const accessToken = buildErrorMonitorEnv(
    monitor,
    repo,
    team,
    workspaceDir,
  ).DATADOG_ACCESS_TOKEN?.trim();
  const name = `monitor ${monitor.id}`;
  const workspaceSuffix = workspaceFlagFor(workspaceConfigPath(workspaceDir));
  if (!accessToken) {
    return {
      ...ROW,
      status: "fail",
      detail: `${name}: no DATADOG_ACCESS_TOKEN`,
      hint:
        `Run \`devintern worker connect datadog${workspaceSuffix}\` for this service, ` +
        "or set DATADOG_ACCESS_TOKEN to a Datadog access token with error_tracking_read",
      nextStep: connectStep(monitor, workspaceDir),
    };
  }
  if (ctx.offline) {
    return {
      ...ROW,
      status: "warn",
      detail: `${name}: DATADOG_ACCESS_TOKEN is set, not checked (--offline)`,
      hint: "Rerun `devintern worker doctor` without --offline to check the token",
    };
  }
  try {
    const client = new DatadogClient({
      requestTimeoutMs: ctx.timeoutMs,
      ...ctx.deps.datadogRequests,
      accessToken,
      service: monitor.service,
      site: monitor.site,
      query: monitor.query,
    });
    const { length } = await client.fetchIssues();
    return {
      ...ROW,
      status: "ok",
      detail: `${name}: access token works on ${monitor.site}, ${length} open issue${length === 1 ? "" : "s"} for service ${monitor.service} in the last ${DATADOG_WINDOW_DAYS} days`,
    };
  } catch (error) {
    const rejected = error instanceof SourceFetchError && error.httpStatus === 401;
    const rateLimited = error instanceof SourceFetchError && error.status === "rate-limited";
    return {
      ...ROW,
      status: rateLimited ? "warn" : "fail",
      detail: `${name}: ${(error as Error).message}`,
      hint: failureHint(monitor, error, datadogConnectCommand(monitor, "--yes", workspaceSuffix)),
      ...(rejected && !monitor.env?.DATADOG_ACCESS_TOKEN
        ? { nextStep: connectStep(monitor, workspaceDir) }
        : {}),
    };
  }
}

/** The token check, plus a warning when the token is usable but not saved anywhere. */
async function monitorChecks(
  monitor: DatadogErrorMonitorConfig,
  ctx: DatadogCheckContext,
): Promise<ReadinessCheck[]> {
  const { config, workspaceDir } = ctx;
  const check = await monitorCheck(monitor, ctx);
  // A failure comes first: its own hint says how to fix the token.
  if (
    check.status === "fail" ||
    hasSavedMonitorToken(config, monitor, "DATADOG_ACCESS_TOKEN", workspaceDir)
  ) {
    return [check];
  }
  const workspaceSuffix = workspaceFlagFor(workspaceConfigPath(workspaceDir));
  return [
    check,
    shellOnlyTokenCheck({
      row: ROW,
      monitorId: monitor.id,
      key: "DATADOG_ACCESS_TOKEN",
      saveCommand: datadogConnectCommand(monitor, "--yes", workspaceSuffix),
    }),
  ];
}

/** Check each enabled Datadog monitor's token with the search the worker polls with. */
export async function datadogCredentialChecks(ctx: DatadogCheckContext): Promise<ReadinessCheck[]> {
  const { config } = ctx;
  const checks = await Promise.all(
    // Only what the worker polls: automations-only mode has no error monitors.
    polledErrorMonitors(config)
      .filter((monitor) => monitor.provider === "datadog")
      .filter((monitor) => config.repos.some((repo) => repo.name === monitor.repo))
      .map((monitor) => monitorChecks(monitor, ctx)),
  );
  return checks.flat();
}
