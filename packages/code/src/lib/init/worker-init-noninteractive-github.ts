/**
 * Flags-mode `worker init`: the "GitHub credential" action that `worker doctor`
 * does not always report but setup must.
 */

import { uncredentialedGitHubCheck } from "../observability/github-credential-check";
import { personStepOf } from "../observability/person-step";
import type { ReadinessCheck } from "../observability/readiness";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { workerWorkspaceView } from "../workspace/manual-only";
import { workspaceConfigPath } from "../workspace/paths";
import type { FlagsRun } from "./worker-init-run";

/**
 * Setup never reports success while GitHub runs that open pull requests have
 * no credential, or while a `gh` token was left unsaved in favor of the
 * sign-in.
 *
 * @param readiness - The doctor checks; nothing is added when they already ask for a GitHub credential
 * @param rerun - The setup command to run again with a token
 */
export function missingGitHubCredentialCheck(
  run: FlagsRun,
  readiness: readonly ReadinessCheck[],
  rerun: string,
): ReadinessCheck | null {
  const asked = readiness.some((check) => {
    const step = personStepOf(check);
    return step?.kind === "connect" && step.target === "github";
  });
  if (asked) return null;
  let config: WorkspaceConfig;
  try {
    config = workerWorkspaceView(loadWorkspaceConfig(workspaceConfigPath(run.workspaceDir)));
  } catch {
    // Reported by the workspace-config check.
    return null;
  }
  return uncredentialedGitHubCheck(config, {
    workspaceDir: run.workspaceDir,
    processEnv: run.deps.processEnv ?? process.env,
    signIn: run.plan?.githubSignInPreferred ?? false,
    rerun,
  });
}
