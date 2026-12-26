/** Reading and writing Datadog `[[error_monitors]]` entries and their token files. */

import { DEFAULT_DATADOG_SITE } from "../observability/datadog-query";
import type { DatadogSite } from "../observability/datadog-query";
import type { DatadogErrorMonitorConfig, WorkspaceConfig } from "./config";
import { writeErrorMonitor } from "./error-monitor-file";
import type { ErrorMonitorWriteResult } from "./error-monitor-file";

/** The settings that tell Datadog monitors apart. */
export interface DatadogMonitorTarget {
  site: DatadogSite;
  service: string;
  repo: string;
  query?: string;
}

/**
 * The configured Datadog monitor for this site, service, and repo, if any.
 * When several differ only by `query`, the one with the given query wins.
 */
export function findDatadogErrorMonitor(
  config: WorkspaceConfig,
  target: DatadogMonitorTarget,
): DatadogErrorMonitorConfig | undefined {
  const matches = config.errorMonitors.filter(
    (monitor): monitor is DatadogErrorMonitorConfig =>
      monitor.provider === "datadog" &&
      monitor.site === target.site &&
      monitor.service === target.service &&
      monitor.repo === target.repo,
  );
  return matches.find((monitor) => monitor.query === target.query) ?? matches[0];
}

/** Add one repo-bound Datadog monitor; idempotent per site, service, and repo. */
export function writeDatadogErrorMonitor(
  workspaceDir: string,
  target: DatadogMonitorTarget,
  accessToken: string,
): ErrorMonitorWriteResult {
  return writeErrorMonitor(
    workspaceDir,
    {
      vendor: "Datadog",
      provider: "datadog",
      name: target.service,
      fallbackId: "datadog-service",
      settings: [
        ["repo", target.repo],
        ["service", target.service],
        ["site", target.site === DEFAULT_DATADOG_SITE ? undefined : target.site],
        ["query", target.query],
      ],
      token: { key: "DATADOG_ACCESS_TOKEN", value: accessToken },
    },
    (config) => findDatadogErrorMonitor(config, target),
  );
}
