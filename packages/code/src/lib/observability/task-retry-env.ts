/**
 * What a retry spawned by the standalone dashboard needs to know about the run
 * it repeats. `devintern <TASK> --force` alone looks like a run started by
 * hand, which plan approval does not cover, so it would implement a plan
 * nobody approved.
 */

import type { RunRecord } from "../state/run-recorder";
import { actionedSourceKey } from "../task/actioned-state";
import { PLAN_APPROVAL_ENV } from "../task/plan-approval/mode";
import { loadWorkspaceConfig } from "../workspace/config";
import { findRepo, findTeam } from "../workspace/config-lookup";
import { resolvePlanApproval } from "../workspace/config-teams-repos";
import { ACTIONED_SOURCE_ENV, WORKSPACE_REPO_ENV, WORKSPACE_TEAM_ENV } from "../workspace/env";
import { hasWorkspace, workspaceConfigPath } from "../workspace/paths";

/**
 * Environment that makes a spawned retry follow the worker's plan approval for
 * the ticket: the setting, read now so that a change applies, and the identity
 * the worker filed the plan under. The team and repository are recorded on the
 * new run too, so a retry of the retry finds the same plan.
 *
 * @param dbPath - Database that holds the run, and with it the ticket's plan
 * @returns Nothing to add when there is no workspace, and so no worker
 * @throws When `workspace.toml` is invalid: whether the ticket needs an
 *   approval is then unknown
 */
export function taskRetryEnv(
  run: Pick<RunRecord, "origin" | "team" | "repo" | "tracker">,
  workspaceDir: string,
  dbPath: string,
): Record<string, string | undefined> {
  if (run.origin === "error_monitor" || !hasWorkspace(workspaceDir)) return {};
  const config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  const team = run.team ? findTeam(config, run.team) : undefined;
  const repo = run.repo ? findRepo(config, run.repo) : undefined;
  return {
    WEBHOOK_QUEUE_DB: dbPath,
    [PLAN_APPROVAL_ENV]: resolvePlanApproval(config.defaults, repo ?? {}),
    [ACTIONED_SOURCE_ENV]: actionedSourceKey(
      team?.tracker ?? (run.team ? run.tracker : (config.defaults.tracker ?? run.tracker)),
      run.team,
    ),
    ...(run.team ? { [WORKSPACE_TEAM_ENV]: run.team } : {}),
    ...(run.repo ? { [WORKSPACE_REPO_ENV]: run.repo } : {}),
  };
}
