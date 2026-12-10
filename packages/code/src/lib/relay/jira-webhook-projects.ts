/**
 * Which Jira projects a connection's dynamic webhook covers: the team's
 * (or the workspace default's) projects from `workspace.toml`.
 */

import { normalizeProjectKeys } from "@devintern/task-trackers";

import { loadWorkspaceConfig } from "../workspace/config";
import { parseEnvFile, teamTrackerEnv } from "../workspace/env";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";

/** Project keys named by `project = KEY` or `project IN (A, "B")` clauses of a JQL query. */
export function projectKeysInQuery(query: string | undefined): string[] {
  if (!query) return [];
  const keys: string[] = [];
  const clause = /\bproject\s*(?:=|in)\s*(?:\(([^)]*)\)|("[^"]*"|'[^']*'|[A-Za-z][A-Za-z0-9_]*))/gi;
  for (const match of query.matchAll(clause)) {
    for (const part of (match[1] ?? match[2] ?? "").split(",")) {
      keys.push(part.trim().replace(/^["']|["']$/g, ""));
    }
  }
  return normalizeProjectKeys(keys);
}

/**
 * The project keys for a connection, first source that has any:
 * 1. the `project` clause of the team's (or `[defaults]`) task query,
 * 2. the team's `JIRA_DEFAULT_PROJECT_KEY`,
 * 3. the workspace default project key (workspace `.env`),
 * 4. the projects under `[trackers.jira.projects]`.
 *
 * @returns Upper-case sorted keys; empty when nothing names a project
 */
export function jiraWebhookProjectKeys(
  workspaceDir: string,
  team: string | undefined,
  processEnv: Record<string, string | undefined> = process.env,
): string[] {
  let config: ReturnType<typeof loadWorkspaceConfig> | null = null;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch {
    // No readable workspace.toml: fall back to the environment.
  }
  const teamConfig = team ? config?.teams.find((entry) => entry.name === team) : undefined;
  const workspaceEnv = {
    ...processEnv,
    ...parseEnvFile(workspaceEnvPath(workspaceDir)),
  };
  const teamEnv = teamConfig ? teamTrackerEnv(teamConfig, workspaceDir) : {};
  const query = teamConfig ? teamConfig.taskQuery : config?.defaults.taskQuery;
  const candidates = [
    projectKeysInQuery(query),
    normalizeProjectKeys([teamEnv.JIRA_DEFAULT_PROJECT_KEY ?? ""]),
    normalizeProjectKeys([workspaceEnv.JIRA_DEFAULT_PROJECT_KEY ?? ""]),
    normalizeProjectKeys(Object.keys(config?.trackerSettings?.jira?.projects ?? {})),
  ];
  return candidates.find((keys) => keys.length > 0) ?? [];
}
