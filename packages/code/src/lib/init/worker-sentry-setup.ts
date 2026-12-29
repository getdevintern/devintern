/** Shared interactive Sentry setup for worker init and worker connect. */

import { existsSync, readFileSync } from "fs";
import { join } from "path";

import { parseEnvContent } from "@devintern/task-trackers";

import { resolveWizardPrompts } from "../cli/prompt-session";
import { resolveSentryAuth } from "../observability/sentry-auth";
import { DEFAULT_SENTRY_BASE_URL, SentryClient } from "../observability/sentry-client";
import { sentryStoreTokenCommand } from "../observability/sentry-credential-check";
import { loadWorkspaceConfig } from "../workspace/config";
import type { SentryErrorMonitorConfig } from "../workspace/config";
import { hasSavedMonitorToken } from "../workspace/error-monitor-file";
import {
  findSentryErrorMonitor,
  refreshSentryMonitorToken,
  writeSentryErrorMonitor,
} from "../workspace/sentry-monitor";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { splitListFlag } from "./worker-token-monitors";

export type SentrySetupPromptFn = (question: string) => Promise<string>;
export type SentrySetupLogFn = (message: string) => void;

export interface SentryValidationOptions {
  authToken: string;
  organization: string;
  project: string;
  baseUrl: string;
  query?: string;
}

export interface WorkerSentrySetupOptions {
  workspaceDir: string;
  repoName?: string;
  prompt?: SentrySetupPromptFn;
  /** Hidden-input prompt for the auth token; defaults to `prompt` when that is given. */
  promptSecret?: SentrySetupPromptFn;
  log?: SentrySetupLogFn;
  validateSentry?: (options: SentryValidationOptions) => Promise<number>;
}

export interface WorkerSentrySetupResult {
  ok: boolean;
}

export async function defaultValidateSentry(options: SentryValidationOptions): Promise<number> {
  const issues = await new SentryClient(options).fetchUnresolvedIssues();
  return issues.length;
}

function logStoredToken(workspaceDir: string, envFile: string, log: SentrySetupLogFn): void {
  log(`🔐 Stored its token in ${join(workspaceDir, envFile)} (mode 0600).`);
}

/** Say that a monitor with a saved token was left alone, and how to replace that token. */
function reportConfigured(
  monitor: SentryErrorMonitorConfig,
  workspaceDir: string,
  log: SentrySetupLogFn,
): void {
  log(`   Sentry monitor "${monitor.id}" is already configured; no duplicate added.`);
  log(
    monitor.env?.SENTRY_AUTH_TOKEN
      ? "   Its SENTRY_AUTH_TOKEN is set inline. To replace it, edit the " +
          `[[error_monitors]] entry "${monitor.id}" in workspace.toml.`
      : "   It keeps its saved token. To replace it, set SENTRY_AUTH_TOKEN and run: " +
          sentryStoreTokenCommand(monitor, workspaceDir),
  );
}

/** Save the token for an existing monitor that has none; false when it cannot be. */
function storeToken(
  workspaceDir: string,
  monitor: SentryErrorMonitorConfig,
  authToken: string,
  log: SentrySetupLogFn,
): boolean {
  const usedIntegration = resolveSentryAuth(monitor, {}, workspaceDir) !== null;
  const envFile = refreshSentryMonitorToken(workspaceDir, monitor, authToken);
  if (!envFile) {
    log(
      `⚠️  The token was not saved: monitor "${monitor.id}" sets SENTRY_AUTH_TOKEN inline. ` +
        "Edit [[error_monitors]] in workspace.toml.",
    );
    return false;
  }
  log(`   Sentry monitor "${monitor.id}" had no saved token.`);
  logStoredToken(workspaceDir, envFile, log);
  if (usedIntegration) {
    log(`   Monitor "${monitor.id}" now uses this token instead of the Sentry integration.`);
  }
  return true;
}

interface SentryAnswers {
  authToken: string;
  organization: string;
  projects: string[];
  repo: string;
  baseUrl: string;
  query?: string;
}

/** Check every project; false, after saying which one failed, when any does. */
async function validateProjects(
  { authToken, organization, projects, baseUrl, query }: SentryAnswers,
  validate: (options: SentryValidationOptions) => Promise<number>,
  log: SentrySetupLogFn,
): Promise<boolean> {
  for (const project of projects) {
    const subject = projects.length > 1 ? `${organization}/${project}: ` : "";
    try {
      const issueCount = await validate({ authToken, organization, project, baseUrl, query });
      log(`✅ Sentry access works: ${subject}${issueCount} unresolved issue(s) currently match.`);
    } catch (error) {
      const reason = (error as Error).message.split(authToken).join("***");
      log(`⚠️  Sentry setup skipped: ${subject}${reason}`);
      log("   No monitor or credential file was written.");
      return false;
    }
  }
  return true;
}

/**
 * Add a monitor per project, or store the token for an existing monitor that
 * has none; false when a token could not be stored.
 */
function writeProjects(
  workspaceDir: string,
  { projects, ...answers }: SentryAnswers,
  log: SentrySetupLogFn,
): boolean {
  const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  let ok = true;
  for (const project of projects) {
    const existing = findSentryErrorMonitor(config, { ...answers, project });
    if (existing) {
      if (hasSavedMonitorToken(config, existing, "SENTRY_AUTH_TOKEN", workspaceDir)) {
        reportConfigured(existing, workspaceDir, log);
      } else if (!storeToken(workspaceDir, existing, answers.authToken, log)) {
        ok = false;
      }
      continue;
    }
    const { id, envFile } = writeSentryErrorMonitor(workspaceDir, { ...answers, project });
    log(`💾 Added [[error_monitors]] "${id}" to workspace.toml.`);
    if (envFile) logStoredToken(workspaceDir, envFile, log);
  }
  return ok;
}

/** Validate and add Sentry error monitors, one per project, to an existing workspace. */
export async function runWorkerSentrySetup(
  options: WorkerSentrySetupOptions,
): Promise<WorkerSentrySetupResult> {
  const log = options.log ?? console.log;
  const session = await resolveWizardPrompts(options);
  const { prompt, promptSecret } = session;

  try {
    const config = loadWorkspaceConfig(workspaceConfigPath(options.workspaceDir));
    let repoName = options.repoName;
    if (repoName && !config.repos.some((repo) => repo.name === repoName)) {
      log(`⚠️  Sentry setup skipped: workspace repository "${repoName}" does not exist.`);
      return { ok: false };
    }
    if (!repoName && config.repos.length === 1) repoName = config.repos[0]?.name;
    if (!repoName) {
      log(`   Workspace repositories: ${config.repos.map((repo) => repo.name).join(", ")}`);
      repoName = (await prompt("Repository for this Sentry project: ")).trim();
      if (!config.repos.some((repo) => repo.name === repoName)) {
        log(`⚠️  Sentry setup skipped: workspace repository "${repoName}" does not exist.`);
        return { ok: false };
      }
    }

    const baseUrl =
      (await prompt(`Sentry URL [${DEFAULT_SENTRY_BASE_URL}]: `)).trim() || DEFAULT_SENTRY_BASE_URL;
    const organization = (await prompt("Sentry organization slug: ")).trim();
    const projects = splitListFlag([
      await prompt("Sentry project slug (separate several with commas): "),
    ]);
    const sentryQuery = (
      await prompt("Sentry search filter (optional, e.g. environment:production): ")
    ).trim();

    if (!organization || projects.length === 0) {
      log("⚠️  Sentry setup skipped: organization and project slugs are required.");
      return { ok: false };
    }

    const envPath = workspaceEnvPath(options.workspaceDir);
    const workspaceEnv = parseEnvContent(existsSync(envPath) ? readFileSync(envPath, "utf8") : "");
    const existingToken = process.env.SENTRY_AUTH_TOKEN || workspaceEnv.SENTRY_AUTH_TOKEN;
    if (existingToken) log("   Using SENTRY_AUTH_TOKEN from the existing environment.");
    log(
      "   Create a token with event:write access: https://sentry.io/settings/account/api/auth-tokens/",
    );
    const authToken =
      existingToken || (await promptSecret("Sentry auth token (input hidden): ")).trim();
    if (!authToken) {
      log("⚠️  Sentry setup skipped: an auth token is required.");
      return { ok: false };
    }

    const answers: SentryAnswers = {
      authToken,
      organization,
      projects,
      repo: repoName,
      baseUrl,
      query: sentryQuery || undefined,
    };
    const validate = options.validateSentry ?? defaultValidateSentry;
    if (!(await validateProjects(answers, validate, log))) return { ok: false };
    try {
      return { ok: writeProjects(options.workspaceDir, answers, log) };
    } catch (error) {
      log(`⚠️  Sentry setup did not finish: ${(error as Error).message}`);
      return { ok: false };
    }
  } finally {
    session.close();
  }
}
