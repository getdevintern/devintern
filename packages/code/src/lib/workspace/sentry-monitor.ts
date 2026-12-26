/** Reading and writing Sentry `[[error_monitors]]` entries and their token files. */

import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";

import { parseWorkspaceConfig } from "./config";
import type { SentryErrorMonitorConfig, WorkspaceConfig } from "./config";
import { tomlString } from "./init";
import { workspaceConfigPath } from "./paths";

export interface SentryMonitorInput {
  /** Stored in the monitor's own env file; omit for the Sentry integration. */
  authToken?: string;
  organization: string;
  project: string;
  repo: string;
  baseUrl?: string;
  query?: string;
}

export interface SentryMonitorWriteResult {
  id: string;
  /** Absent for a monitor that uses the Sentry integration. */
  envFile?: string;
  added: boolean;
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

/**
 * Give a monitor without an env file (one that used the Sentry integration) its
 * own, adding `env_file` to its entry while preserving hand-written TOML.
 */
function addSentryMonitorEnvFile(workspaceDir: string, id: string, authToken: string): string {
  const configPath = workspaceConfigPath(workspaceDir);
  const lines = readFileSync(configPath, "utf8").split("\n");
  let envFile = `env/${id}.env`;
  for (let suffix = 2; existsSync(join(workspaceDir, envFile)); suffix++) {
    envFile = `env/${id}-${suffix}.env`;
  }
  const withLineAfter = (index: number) =>
    [
      ...lines.slice(0, index + 1),
      `env_file = ${tomlString(envFile)}`,
      ...lines.slice(index + 1),
    ].join("\n");
  // The entry to edit is the one whose parsed config gains the env file.
  const updated = lines
    .flatMap((line, index) =>
      /^\s*\[\[\s*error_monitors\s*\]\]/.test(line) ? [withLineAfter(index)] : [],
    )
    .find((candidate) => {
      try {
        return parseWorkspaceConfig(candidate, configPath).errorMonitors.some(
          (monitor) => monitor.id === id && monitor.envFile === envFile,
        );
      } catch {
        // Another entry that already has an env_file now has two.
        return false;
      }
    });
  if (!updated) {
    throw new Error(`Could not add env_file to monitor "${id}"; add it in workspace.toml.`);
  }
  const envPath = join(workspaceDir, envFile);
  mkdirSync(dirname(envPath), { recursive: true });
  writeFileSync(envPath, `SENTRY_AUTH_TOKEN=${authToken}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(envPath, 0o600);
  try {
    writeFileSync(configPath, updated);
  } catch (error) {
    unlinkSync(envPath);
    throw error;
  }
  return envFile;
}

/**
 * Replace `SENTRY_AUTH_TOKEN` in a monitor's own env file, keeping other lines
 * and the owner-only mode. A monitor without an env file gets one.
 *
 * @returns The workspace-relative env file path, or null when the monitor's
 *   inline `env` sets the token, which would win over any file.
 */
export function refreshSentryMonitorToken(
  workspaceDir: string,
  monitor: { id: string; envFile?: string; env?: Record<string, string> },
  authToken: string,
): string | null {
  if (monitor.env?.SENTRY_AUTH_TOKEN) return null;
  if (!monitor.envFile) return addSentryMonitorEnvFile(workspaceDir, monitor.id, authToken);
  const path = join(workspaceDir, monitor.envFile);
  const lines = existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.length > 0 && !/^\s*SENTRY_AUTH_TOKEN\s*=/.test(line))
    : [];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${[...lines, `SENTRY_AUTH_TOKEN=${authToken}`].join("\n")}\n`, {
    mode: 0o600,
  });
  chmodSync(path, 0o600);
  return monitor.envFile;
}

/**
 * Add one repo-bound Sentry monitor while preserving hand-written TOML.
 * Re-running setup for the same Sentry project is idempotent.
 */
export function writeSentryErrorMonitor(
  workspaceDir: string,
  input: SentryMonitorInput,
): SentryMonitorWriteResult {
  const configPath = workspaceConfigPath(workspaceDir);
  const content = readFileSync(configPath, "utf8");
  const config = parseWorkspaceConfig(content, configPath);
  const existing = findSentryErrorMonitor(config, input);
  if (existing) {
    const existingEnvPath = join(workspaceDir, existing.envFile ?? "");
    if (existing.envFile && existsSync(existingEnvPath)) chmodSync(existingEnvPath, 0o600);
    return {
      id: existing.id,
      envFile: existing.envFile,
      added: false,
    };
  }

  const stem = `sentry-${input.project}`
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  const usedIds = new Set(config.errorMonitors.map((monitor) => monitor.id.toLowerCase()));
  let id = stem || "sentry-project";
  for (
    let suffix = 2;
    usedIds.has(id.toLowerCase()) || existsSync(join(workspaceDir, "env", `${id}.env`));
    suffix++
  ) {
    id = `${stem || "sentry-project"}-${suffix}`;
  }
  // Without a token the monitor uses the Sentry integration, so it needs no env file.
  const envFile = input.authToken ? `env/${id}.env` : undefined;
  const lines = [
    "",
    "# Sentry auto-fixes — written by DevIntern worker setup",
    "[[error_monitors]]",
    `id = ${tomlString(id)}`,
    'provider = "sentry"',
    `repo = ${tomlString(input.repo)}`,
    `organization = ${tomlString(input.organization)}`,
    `project = ${tomlString(input.project)}`,
  ];
  if (input.baseUrl && normalizeSentryBaseUrl(input.baseUrl) !== "https://sentry.io") {
    lines.push(`base_url = ${tomlString(normalizeSentryBaseUrl(input.baseUrl))}`);
  }
  if (input.query) lines.push(`query = ${tomlString(input.query)}`);
  if (envFile) lines.push(`env_file = ${tomlString(envFile)}`);
  lines.push("");

  const updated = `${content.trimEnd()}${lines.join("\n")}`;
  parseWorkspaceConfig(updated, configPath);

  if (!envFile) {
    writeFileSync(configPath, updated);
    return { id, added: true };
  }

  // Write credentials first: if the later config write fails, the worker is
  // left unchanged instead of gaining an enabled source with no token.
  const envPath = join(workspaceDir, envFile);
  mkdirSync(join(workspaceDir, "env"), { recursive: true });
  writeFileSync(envPath, `SENTRY_AUTH_TOKEN=${input.authToken}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  chmodSync(envPath, 0o600);
  try {
    writeFileSync(configPath, updated);
  } catch (error) {
    unlinkSync(envPath);
    throw error;
  }
  return { id, envFile, added: true };
}
