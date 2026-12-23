// Which labels mark an issue as endorsed for a run: the ones the run's own
// ready-tasks query selects on. Applying any one of them endorses the text, also
// when a query requires several.
import { extractQueryLabels } from "../trackers/query-labels";
import { loadWorkspaceConfig } from "../workspace/config";
import { findTeam } from "../workspace/config-lookup";
import { WORKSPACE_TEAM_ENV } from "../workspace/env";
import { resolveWorkspaceDir, workspaceConfigPath } from "../workspace/paths";

const DEFAULT_TRIGGER_LABEL = "devintern";

/** The workspace's ready-tasks query for this run, or "" without a workspace. */
function configuredTaskQuery(env: Record<string, string | undefined>): string {
  try {
    const config = loadWorkspaceConfig(workspaceConfigPath(resolveWorkspaceDir(env)));
    const team = env[WORKSPACE_TEAM_ENV];
    return (team ? findTeam(config, team)?.taskQuery : config.defaults.taskQuery) ?? "";
  } catch {
    return "";
  }
}

/**
 * @param query - The `--query` of this run, if any.
 * @returns Labels from that query and the workspace's; `devintern` when
 *   neither selects on a label.
 */
export function resolveTriggerLabels(
  query: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const labels = [
    ...extractQueryLabels(query ?? ""),
    ...extractQueryLabels(configuredTaskQuery(env)),
  ];
  return labels.length > 0 ? [...new Set(labels)] : [DEFAULT_TRIGGER_LABEL];
}
