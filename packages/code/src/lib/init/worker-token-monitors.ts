/**
 * The access-token setup shared by the `devintern worker connect` error-monitor
 * targets: read the token, pick the repository, check every target against the
 * vendor, then write or refresh the monitors.
 */

import { resolve } from "path";

import { loadWorkspaceConfig } from "../workspace/config";
import type { ErrorMonitorConfig, WorkspaceConfig } from "../workspace/config";
import { refreshErrorMonitorToken } from "../workspace/error-monitor-file";
import type { ErrorMonitorToken, ErrorMonitorWriteResult } from "../workspace/error-monitor-file";
import { workspaceConfigPath } from "../workspace/paths";
import { readEnvFile } from "./worker-init-noninteractive-plan";

export interface TokenMonitorFailure<TCode extends string> {
  ok: false;
  code: TCode;
  error: string;
  /** Flags or variables that were not supplied. */
  missing?: string[];
}

/** Split repeated or comma-separated flag values and drop blanks and duplicates. */
export function splitListFlag(values: string[]): string[] {
  return [
    ...new Set(
      values
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
}

/** Read the token from a 0600 `--env-file` when given, else from the environment. */
export function resolveMonitorToken(
  key: ErrorMonitorToken["key"],
  source: { envFile?: string; cwd: string; env: Record<string, string | undefined> },
): ErrorMonitorToken | TokenMonitorFailure<"missing_token" | "env_file_unreadable"> {
  const { envFile } = source;
  if (envFile) {
    const read = readEnvFile(resolve(source.cwd, envFile));
    if (!read.ok) return { ok: false, code: "env_file_unreadable", error: read.error };
    const value = read.values[key]?.trim();
    if (value) return { key, value };
    return {
      ok: false,
      code: "missing_token",
      error: `--env-file ${envFile} does not define ${key}.`,
      missing: [key],
    };
  }
  const value = source.env[key]?.trim();
  if (value) return { key, value };
  return {
    ok: false,
    code: "missing_token",
    error:
      `${key} is not set. Put it in the environment or in a file passed with ` +
      "--env-file <path> (mode 0600); it is never accepted as a flag.",
    missing: [key],
  };
}

/** Load workspace.toml and pick the repository the monitors belong to. */
export function loadMonitorWorkspace(
  workspaceDir: string,
  requestedRepo: string | undefined,
):
  | { config: WorkspaceConfig; repo: string }
  | TokenMonitorFailure<"write_failed" | "unknown_repo" | "repo_required"> {
  let config: WorkspaceConfig;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch (error) {
    return { ok: false, code: "write_failed", error: (error as Error).message };
  }
  const names = config.repos.map((repo) => repo.name);
  // `worker scaffold` creates a workspace without repositories.
  if (names.length === 0) {
    return {
      ok: false,
      code: "repo_required",
      error:
        "This workspace has no repositories yet. " +
        "Run `devintern worker add-repo` inside a checkout first.",
    };
  }
  if (requestedRepo && !names.includes(requestedRepo)) {
    return {
      ok: false,
      code: "unknown_repo",
      error: `Workspace repository "${requestedRepo}" does not exist. Repositories: ${names.join(", ")}.`,
    };
  }
  const repo = requestedRepo ?? (names.length === 1 ? names[0] : undefined);
  if (!repo) {
    return {
      ok: false,
      code: "repo_required",
      error: `Several repositories are configured; pass --repo <name> (${names.join(", ")}).`,
      missing: ["--repo"],
    };
  }
  return { config, repo };
}

/** How one vendor finds, checks, and writes the monitor of a target (a project or service). */
export interface TokenMonitorPlan<TCode extends string> {
  vendor: string;
  workspaceDir: string;
  token: ErrorMonitorToken;
  targets: string[];
  query?: string;
  /** Replace the token of monitors that already exist. */
  yes: boolean;
  find: (target: string) => ErrorMonitorConfig | undefined;
  /** Search the vendor and return how many issues match. */
  validate: (target: string, existing: ErrorMonitorConfig | undefined) => Promise<number>;
  validationCode: TCode;
  describeRejection: (target: string, message: string) => string;
  write: (target: string) => ErrorMonitorWriteResult;
}

export interface TokenMonitorOutcome {
  target: string;
  id: string;
  /** Workspace-relative file holding the monitor's token, when it has one. */
  envFile?: string;
  action: "added" | "updated" | "unchanged";
  matchingIssues: number;
}

export type TokenMonitorResult<TCode extends string> =
  | { ok: true; monitors: TokenMonitorOutcome[]; warnings: string[] }
  | TokenMonitorFailure<TCode | "monitor_exists" | "write_failed">;

/** Replace an existing monitor's token, with a warning for each part left as it was. */
function refreshExisting(
  monitor: ErrorMonitorConfig,
  {
    workspaceDir,
    token,
    query,
  }: Pick<TokenMonitorPlan<string>, "workspaceDir" | "token" | "query">,
  warnings: string[],
): Pick<TokenMonitorOutcome, "id" | "envFile" | "action"> {
  const envFile = refreshErrorMonitorToken(workspaceDir, monitor, token);
  if (!envFile) {
    warnings.push(
      `Monitor "${monitor.id}" sets ${token.key} inline; its token was not changed. Edit [[error_monitors]] in workspace.toml.`,
    );
  }
  if (query && query !== monitor.query) {
    warnings.push(
      `Monitor "${monitor.id}" keeps its existing query; edit [[error_monitors]] in workspace.toml to change it.`,
    );
  }
  return {
    id: monitor.id,
    envFile: envFile ?? undefined,
    action: envFile ? "updated" : "unchanged",
  };
}

/**
 * Validate and add (or, with `yes`, refresh) the monitors of every target.
 * Nothing is written unless every target validates.
 */
export async function setUpTokenMonitors<TCode extends string>(
  plan: TokenMonitorPlan<TCode>,
): Promise<TokenMonitorResult<TCode>> {
  const { vendor, token, targets } = plan;
  const redact = (text: string): string => text.split(token.value).join("***");
  const planned = targets.map((target) => ({ target, found: plan.find(target) }));
  const existing = planned.filter(({ found }) => found).map(({ target }) => target);
  if (existing.length > 0 && !plan.yes) {
    return {
      ok: false,
      code: "monitor_exists",
      error:
        `A ${vendor} monitor already exists for ${existing.join(", ")}. ` +
        "Pass --yes to refresh its stored token.",
    };
  }

  const counts = new Map<string, number>();
  for (const { target, found } of planned) {
    try {
      counts.set(target, await plan.validate(target, found));
    } catch (error) {
      const reason = plan.describeRejection(target, redact((error as Error).message));
      return { ok: false, code: plan.validationCode, error: `${reason}. Nothing was written.` };
    }
  }

  const monitors: TokenMonitorOutcome[] = [];
  const warnings: string[] = [];
  try {
    for (const { target, found } of planned) {
      const matchingIssues = counts.get(target) ?? 0;
      if (found) {
        monitors.push({ target, ...refreshExisting(found, plan, warnings), matchingIssues });
        continue;
      }
      const { id, envFile, added } = plan.write(target);
      monitors.push({ target, id, envFile, action: added ? "added" : "unchanged", matchingIssues });
    }
  } catch (error) {
    return { ok: false, code: "write_failed", error: redact((error as Error).message) };
  }
  return { ok: true, monitors, warnings };
}
