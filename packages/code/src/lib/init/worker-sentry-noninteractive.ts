/**
 * Non-interactive `devintern worker connect sentry`: the same validation and
 * `[[error_monitors]]` / env-file writes as the interactive flow, driven by
 * flags and an auth token from the environment or a 0600 `--env-file`.
 */

import { DEFAULT_SENTRY_BASE_URL } from "../observability/sentry-client";
import { findSentryErrorMonitor, writeSentryErrorMonitor } from "../workspace/sentry-monitor";
import { defaultValidateSentry } from "./worker-sentry-setup";
import type { SentryValidationOptions } from "./worker-sentry-setup";
import {
  loadMonitorWorkspace,
  resolveMonitorToken,
  setUpTokenMonitors,
} from "./worker-token-monitors";
import type { TokenMonitorFailure } from "./worker-token-monitors";

/** Flags that select the non-interactive Sentry flow. */
export interface SentryConnectFlags {
  organization?: string;
  /** One or more project slugs (repeated flag or comma-separated). */
  projects: string[];
  baseUrl?: string;
  query?: string;
  /** Path to a 0600 file holding `SENTRY_AUTH_TOKEN`. */
  envFile?: string;
  /** Update monitors that already exist. */
  yes: boolean;
}

export interface SentryMonitorReport {
  id: string;
  organization: string;
  project: string;
  repo: string;
  baseUrl: string;
  /** Workspace-relative file holding the monitor's token, when it has one. */
  envFile?: string;
  action: "added" | "updated" | "unchanged";
  unresolvedIssues: number;
}

export type SentryNonInteractiveResult =
  | { ok: true; monitors: SentryMonitorReport[]; warnings: string[] }
  | TokenMonitorFailure<
      | "missing_flags"
      | "missing_token"
      | "env_file_unreadable"
      | "invalid_sentry_url"
      | "repo_required"
      | "unknown_repo"
      | "monitor_exists"
      | "sentry_validation_failed"
      | "write_failed"
    >;

export interface SentryNonInteractiveOptions {
  workspaceDir: string;
  repoName?: string;
  flags: SentryConnectFlags;
  /** Base for a relative `--env-file`. */
  cwd: string;
  /** Credential environment (workspace `.env` already layered under the process env). */
  env: Record<string, string | undefined>;
  validateSentry?: (options: SentryValidationOptions) => Promise<number>;
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Validate and add (or, with `--yes`, refresh) Sentry error monitors without
 * prompting. Nothing is written unless every project validates.
 */
export async function runNonInteractiveSentrySetup(
  options: SentryNonInteractiveOptions,
): Promise<SentryNonInteractiveResult> {
  const { flags } = options;
  const missing = [
    ...(flags.organization ? [] : ["--org"]),
    ...(flags.projects.length > 0 ? [] : ["--project"]),
  ];
  if (missing.length > 0) {
    return {
      ok: false,
      code: "missing_flags",
      error: `Missing ${missing.join(" and ")}: the non-interactive Sentry setup needs the organization and project slugs.`,
      missing,
    };
  }
  const organization = flags.organization!;
  const baseUrl = (flags.baseUrl?.trim() || DEFAULT_SENTRY_BASE_URL).replace(/\/+$/, "");
  if (!isHttpUrl(baseUrl)) {
    return {
      ok: false,
      code: "invalid_sentry_url",
      error: `--sentry-url must be an http(s) URL, for example https://de.sentry.io (got "${baseUrl}").`,
    };
  }

  const workspace = loadMonitorWorkspace(options.workspaceDir, options.repoName);
  if ("ok" in workspace) return workspace;
  const { config, repo } = workspace;

  const token = resolveMonitorToken("SENTRY_AUTH_TOKEN", {
    envFile: flags.envFile,
    cwd: options.cwd,
    env: options.env,
  });
  if ("ok" in token) return token;

  const validate = options.validateSentry ?? defaultValidateSentry;
  const query = flags.query || undefined;
  const result = await setUpTokenMonitors({
    vendor: "Sentry",
    workspaceDir: options.workspaceDir,
    token,
    targets: flags.projects,
    query,
    yes: flags.yes,
    find: (project) => findSentryErrorMonitor(config, { organization, project, repo, baseUrl }),
    validate: (project) =>
      validate({ authToken: token.value, organization, project, baseUrl, query }),
    validationCode: "sentry_validation_failed",
    describeRejection: (project, message) =>
      `Sentry rejected ${organization}/${project}: ${message}`,
    write: (project) =>
      writeSentryErrorMonitor(options.workspaceDir, {
        authToken: token.value,
        organization,
        project,
        repo,
        baseUrl,
        query,
      }),
  });
  if (!result.ok) return result;
  return {
    ...result,
    monitors: result.monitors.map(({ target, id, envFile, action, matchingIssues }) => ({
      id,
      organization,
      project: target,
      repo,
      baseUrl,
      envFile,
      action,
      unresolvedIssues: matchingIssues,
    })),
  };
}
