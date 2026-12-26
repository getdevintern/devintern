/** `Datadog credentials` rows of `devintern worker doctor`, one per enabled monitor. */

import { SourceFetchError } from "../acquirers/source-fetch";
import type { SourceRequestTuning } from "../acquirers/source-request";
import type { DatadogErrorMonitorConfig, WorkspaceConfig } from "../workspace/config";
import { buildErrorMonitorEnv } from "../workspace/env";
import { polledErrorMonitors } from "../workspace/worker-mode";
import { DATADOG_WINDOW_DAYS, DatadogClient } from "./datadog-client";
import type { ReadinessCheck } from "./readiness";

const ROW = { id: "datadog-credentials", label: "Datadog credentials" } as const;

interface DatadogCheckContext {
  config: WorkspaceConfig;
  workspaceDir: string;
  offline: boolean;
  timeoutMs: number;
  deps: { datadogRequests?: SourceRequestTuning };
}

/** What to do about a failed search, by the response it got. */
function failureHint(monitor: DatadogErrorMonitorConfig, error: unknown): string {
  const status = error instanceof SourceFetchError ? error.httpStatus : undefined;
  if (status === 401) {
    return `Create a new access token on ${monitor.site} and set DATADOG_ACCESS_TOKEN; the token is wrong, expired, revoked, or from another site`;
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
  if (!accessToken) {
    return {
      ...ROW,
      status: "fail",
      detail: `${name}: no DATADOG_ACCESS_TOKEN`,
      hint: "Set DATADOG_ACCESS_TOKEN in the monitor's env_file to a Datadog access token with error_tracking_read",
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
    const rateLimited = error instanceof SourceFetchError && error.status === "rate-limited";
    return {
      ...ROW,
      status: rateLimited ? "warn" : "fail",
      detail: `${name}: ${(error as Error).message}`,
      hint: failureHint(monitor, error),
    };
  }
}

/** Check each enabled Datadog monitor's token with the search the worker polls with. */
export function datadogCredentialChecks(ctx: DatadogCheckContext): Promise<ReadinessCheck[]> {
  const { config } = ctx;
  return Promise.all(
    // Only what the worker polls: automations-only mode has no error monitors.
    polledErrorMonitors(config)
      .filter((monitor) => monitor.provider === "datadog")
      .filter((monitor) => config.repos.some((repo) => repo.name === monitor.repo))
      .map((monitor) => monitorCheck(monitor, ctx)),
  );
}
