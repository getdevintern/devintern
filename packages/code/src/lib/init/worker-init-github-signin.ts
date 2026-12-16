/**
 * "Sign in with GitHub" in the worker wizard: the sign-in part of
 * `devintern worker connect github`, offered before the GitHub CLI token and
 * the paste-a-token prompt when the relay can issue GitHub user tokens.
 */

import { createDefaultSupabaseAuthConfig, requireAuthenticatedUser } from "@devintern/auth";
import { createPromptAttempts, resolveGitHubAuth } from "@devintern/task-trackers";

import { workspaceFlagFor } from "../account/worker-pilot";
import { isPromptAbort } from "../cli/prompt-abort";
import { connectGitHubSignIn } from "../relay/github-connect";
import { githubOAuthSupport } from "../relay/github-oauth";
import { resolveRelayUrl } from "../relay/state";
import { parseEnvFile } from "../workspace/env";
import {
  ensureWorkspaceCodeState,
  resolveWorkspaceDir,
  workspaceConfigPath,
  workspaceEnvPath,
} from "../workspace/paths";
import { workerAuthSessionPath } from "./worker-init-activation";
import { ensureSignedIn } from "./worker-init-linear";
import type { PromptRun } from "./worker-init-run";
import type { GitHubWizardConnect } from "./github-credential-prompt";

/** The workspace-wide or implied-team GitHub sign-in already stored, if any. */
export function hasStoredGitHubSignIn(workspaceDir: string): boolean {
  const env = { DEVINTERN_WORKSPACE_DIR: workspaceDir };
  return resolveGitHubAuth(env)?.kind === "oauth";
}

async function signIn(run: PromptRun, workspaceDir: string, relayUrl: string): Promise<boolean> {
  ensureWorkspaceCodeState(workspaceDir);
  if (!(await ensureSignedIn(run, workspaceDir, "GitHub"))) return false;
  try {
    const code = await run.guard(
      connectGitHubSignIn({
        workingDir: workspaceDir,
        relayUrl,
        workspaceFlag: workspaceFlagFor(workspaceConfigPath(workspaceDir)),
        getAccessToken: async () => {
          const user = await requireAuthenticatedUser(
            createDefaultSupabaseAuthConfig(workerAuthSessionPath(run.projectRoot, workspaceDir)),
            "devintern worker login",
          );
          return user.accessToken;
        },
        ...run.deps.githubSignIn,
      }),
    );
    return code === 0 && hasStoredGitHubSignIn(workspaceDir);
  } catch (error) {
    if (isPromptAbort(error)) throw error;
    run.log(`❌ GitHub sign-in failed: ${(error as Error).message}`);
    return false;
  }
}

/**
 * Ask how to connect GitHub and run the sign-in when chosen. A sign-in that
 * does not finish asks again, so a token stays one answer away.
 *
 * @returns `oauth` when the workspace now signs in with GitHub, else `token`
 */
async function chooseGitHubCredential(
  run: PromptRun,
  workspaceDir: string,
  relayUrl: string,
): Promise<"oauth" | "token"> {
  if (hasStoredGitHubSignIn(workspaceDir)) {
    run.log("   Using the saved GitHub sign-in.");
    return "oauth";
  }
  if (run.deps.noRelay || !run.deps.githubSignIn) return "token";
  if ((await githubOAuthSupport(relayUrl)) !== "yes") return "token";
  const reject = createPromptAttempts("GitHub connection");
  for (;;) {
    run.log("\nHow should DevIntern connect to GitHub?");
    run.log("   1. Sign in with GitHub (recommended; pull requests will appear as your account,");
    run.log("      with a “via DevIntern AI” badge)");
    run.log("   2. Use a token (your GitHub CLI token, or paste one)");
    const answer = (await run.prompt("Enter 1 or 2 [1]: ")).trim();
    if (answer === "2") return "token";
    if (answer !== "" && answer !== "1") {
      run.log(`❌ Invalid choice: '${answer}'. Enter 1 or 2.`);
      reject();
      continue;
    }
    if (await signIn(run, workspaceDir, relayUrl)) return "oauth";
    run.log("   GitHub is not connected yet.");
    reject("GitHub did not connect; run `devintern worker init` again, or use a token");
  }
}

/** The wizard's GitHub connection for this run. */
export function githubWizardConnect(run: PromptRun): GitHubWizardConnect {
  return () => {
    const workspaceDir = run.workspaceDir || resolveWorkspaceDir();
    const relayUrl = resolveRelayUrl({
      ...parseEnvFile(workspaceEnvPath(workspaceDir)),
      ...process.env,
    });
    return chooseGitHubCredential(run, workspaceDir, relayUrl);
  };
}
