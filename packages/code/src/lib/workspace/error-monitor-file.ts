/** Writing `[[error_monitors]]` entries and their token files, for every provider. */

import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { dirname, isAbsolute, join } from "path";

import { parseWorkspaceConfig } from "./config";
import type { ErrorMonitorConfig, WorkspaceConfig } from "./config";
import { buildErrorMonitorEnv } from "./env";
import { tomlString } from "./init";
import { workspaceConfigPath } from "./paths";

export interface ErrorMonitorWriteResult {
  id: string;
  /** Absent for a monitor without a token of its own. */
  envFile?: string;
  added: boolean;
}

/** One credential variable of a monitor's env file. */
export interface ErrorMonitorToken {
  key: "SENTRY_AUTH_TOKEN" | "DATADOG_ACCESS_TOKEN";
  value: string;
}

export interface NewErrorMonitor {
  /** Name in the comment above the entry. */
  vendor: string;
  provider: ErrorMonitorConfig["provider"];
  /** What the monitor watches; its id is `<provider>-<name>`. */
  name: string;
  /** Id when `name` has no usable character. */
  fallbackId: string;
  /** Settings after `id` and `provider`, in file order; undefined ones are left out. */
  settings: Array<[key: string, value: string | undefined]>;
  /** Stored in the monitor's own env file. */
  token?: ErrorMonitorToken;
}

/** Where a configured `env_file` lives; the worker resolves it the same way. */
function envFilePath(workspaceDir: string, envFile: string): string {
  return isAbsolute(envFile) ? envFile : join(workspaceDir, envFile);
}

/**
 * Whether the monitor gets a token from a saved env layer. One that only this
 * process's environment has does not count: a worker started elsewhere never
 * sees it.
 */
export function hasSavedMonitorToken(
  config: WorkspaceConfig,
  monitor: ErrorMonitorConfig,
  key: ErrorMonitorToken["key"],
  workspaceDir: string,
): boolean {
  const repo = config.repos.find((entry) => entry.name === monitor.repo);
  const team = config.teams.find((entry) => entry.name === monitor.team);
  if (!repo) return false;
  const env = buildErrorMonitorEnv(monitor, repo, team, workspaceDir, { processEnv: {} });
  return Boolean(env[key]?.trim());
}

/** Create an owner-only env file; fails when it exists. */
function createTokenFile(path: string, token: ErrorMonitorToken): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${token.key}=${token.value}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

/**
 * Write credentials first: if the later config write fails, the worker is
 * left unchanged instead of gaining an enabled source with no token.
 */
function writeTokenThenConfig(
  envPath: string,
  token: ErrorMonitorToken,
  configPath: string,
  config: string,
): void {
  createTokenFile(envPath, token);
  try {
    writeFileSync(configPath, config);
  } catch (error) {
    unlinkSync(envPath);
    throw error;
  }
}

/**
 * Give a monitor without an env file its own, adding `env_file` to its entry
 * while preserving hand-written TOML.
 */
function addMonitorEnvFile(workspaceDir: string, id: string, token: ErrorMonitorToken): string {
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
  writeTokenThenConfig(join(workspaceDir, envFile), token, configPath, updated);
  return envFile;
}

/**
 * Replace the token in a monitor's own env file, keeping other lines and the
 * owner-only mode. A monitor without an env file gets one.
 *
 * @returns The env file path as configured, or null when the monitor's inline
 *   `env` sets the token, which would win over any file.
 */
export function refreshErrorMonitorToken(
  workspaceDir: string,
  monitor: { id: string; envFile?: string; env?: Record<string, string> },
  token: ErrorMonitorToken,
): string | null {
  // Even a blank inline value wins over the file.
  if (monitor.env?.[token.key] !== undefined) return null;
  if (!monitor.envFile) return addMonitorEnvFile(workspaceDir, monitor.id, token);
  const path = envFilePath(workspaceDir, monitor.envFile);
  const assignment = new RegExp(`^\\s*(?:export\\s+)?${token.key}\\s*=`);
  const lines = existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.length > 0 && !assignment.test(line))
    : [];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${[...lines, `${token.key}=${token.value}`].join("\n")}\n`, {
    mode: 0o600,
  });
  chmodSync(path, 0o600);
  return monitor.envFile;
}

/**
 * Add one repo-bound monitor while preserving hand-written TOML. Idempotent:
 * a monitor that `findExisting` returns is reported instead of added again.
 */
export function writeErrorMonitor(
  workspaceDir: string,
  input: NewErrorMonitor,
  findExisting: (config: WorkspaceConfig) => ErrorMonitorConfig | undefined,
): ErrorMonitorWriteResult {
  const configPath = workspaceConfigPath(workspaceDir);
  const content = readFileSync(configPath, "utf8");
  const config = parseWorkspaceConfig(content, configPath);
  const existing = findExisting(config);
  if (existing) {
    const envPath = existing.envFile && envFilePath(workspaceDir, existing.envFile);
    if (envPath && existsSync(envPath)) chmodSync(envPath, 0o600);
    return { id: existing.id, envFile: existing.envFile, added: false };
  }

  const stem =
    `${input.provider}-${input.name}`
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[._-]+|[._-]+$/g, "") || input.fallbackId;
  const usedIds = new Set(config.errorMonitors.map((monitor) => monitor.id.toLowerCase()));
  let id = stem;
  for (
    let suffix = 2;
    usedIds.has(id.toLowerCase()) || existsSync(join(workspaceDir, "env", `${id}.env`));
    suffix++
  ) {
    id = `${stem}-${suffix}`;
  }
  const envFile = input.token ? `env/${id}.env` : undefined;
  const settings: NewErrorMonitor["settings"] = [
    ["id", id],
    ["provider", input.provider],
    ...input.settings,
    ["env_file", envFile],
  ];
  const lines = [
    "",
    `# ${input.vendor} auto-fixes — written by DevIntern worker setup`,
    "[[error_monitors]]",
    ...settings.flatMap(([key, value]) =>
      value === undefined ? [] : [`${key} = ${tomlString(value)}`],
    ),
    "",
  ];
  const updated = `${content.trimEnd()}${lines.join("\n")}`;
  parseWorkspaceConfig(updated, configPath);

  if (input.token && envFile) {
    writeTokenThenConfig(join(workspaceDir, envFile), input.token, configPath, updated);
  } else {
    writeFileSync(configPath, updated);
  }
  return { id, envFile, added: true };
}
