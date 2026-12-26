/** Reading and writing Sentry `[[error_monitors]]` entries and their token files. */

import type { SentryErrorMonitorConfig, WorkspaceConfig } from "./config";
import { refreshErrorMonitorToken, writeErrorMonitor } from "./error-monitor-file";
import type { ErrorMonitorWriteResult } from "./error-monitor-file";

export interface SentryMonitorInput {
  /** Stored in the monitor's own env file; omit for the Sentry integration. */
  authToken?: string;
  organization: string;
  project: string;
  repo: string;
  baseUrl?: string;
  query?: string;
}

const normalizeSentryBaseUrl = (value?: string) =>
  (value ?? "https://sentry.io").replace(/\/+$/, "");

/** The configured Sentry monitor for this organization, project, repo, and base URL, if any. */
export function findSentryErrorMonitor(
  config: WorkspaceConfig,
  input: Pick<SentryMonitorInput, "organization" | "project" | "repo" | "baseUrl">,
): SentryErrorMonitorConfig | undefined {
  return config.errorMonitors.find(
    (monitor): monitor is SentryErrorMonitorConfig =>
      monitor.provider === "sentry" &&
      monitor.organization === input.organization &&
      monitor.project === input.project &&
      monitor.repo === input.repo &&
      normalizeSentryBaseUrl(monitor.baseUrl) === normalizeSentryBaseUrl(input.baseUrl),
  );
}

/** {@link refreshErrorMonitorToken} for a Sentry monitor's `SENTRY_AUTH_TOKEN`. */
export function refreshSentryMonitorToken(
  workspaceDir: string,
  monitor: { id: string; envFile?: string; env?: Record<string, string> },
  authToken: string,
): string | null {
  return refreshErrorMonitorToken(workspaceDir, monitor, {
    key: "SENTRY_AUTH_TOKEN",
    value: authToken,
  });
}

/**
 * Add one repo-bound Sentry monitor while preserving hand-written TOML.
 * Re-running setup for the same Sentry project is idempotent.
 */
export function writeSentryErrorMonitor(
  workspaceDir: string,
  input: SentryMonitorInput,
): ErrorMonitorWriteResult {
  const baseUrl = normalizeSentryBaseUrl(input.baseUrl);
  return writeErrorMonitor(
    workspaceDir,
    {
      vendor: "Sentry",
      provider: "sentry",
      name: input.project,
      fallbackId: "sentry-project",
      settings: [
        ["repo", input.repo],
        ["organization", input.organization],
        ["project", input.project],
        ["base_url", baseUrl === "https://sentry.io" ? undefined : baseUrl],
        ["query", input.query || undefined],
      ],
      // Without a token the monitor uses the Sentry integration, so it needs no env file.
      token: input.authToken ? { key: "SENTRY_AUTH_TOKEN", value: input.authToken } : undefined,
    },
    (config) => findSentryErrorMonitor(config, input),
  );
}
