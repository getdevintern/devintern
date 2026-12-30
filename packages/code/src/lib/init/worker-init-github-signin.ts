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
import type { WizardConnectResult } from "./linear-credential-prompt";
import { ensureSignedIn } from "./worker-init-linear";
import type { PromptRun } from "./worker-init-run";
import type { GitHubCredentialChoice, GitHubWizardConnect } from "./github-credential-prompt";

/** The state of the workspace-wide or implied-team GitHub sign-in already stored. */
function storedGitHubSignIn(workspaceDir: string): "usable" | "revoked" | "none" {
  const auth = resolveGitHubAuth({ DEVINTERN_WORKSPACE_DIR: workspaceDir });
  if (auth?.kind !== "oauth") return "none";
  return auth.credential.needsReauth ? "revoked" : "usable";
}

async function signIn(
  run: PromptRun,
  workspaceDir: string,
  relayUrl: string,
): Promise<WizardConnectResult> {
  ensureWorkspaceCodeState(workspaceDir);
  const devInternSignIn = await ensureSignedIn(run, workspaceDir, "GitHub", {
    alreadyAsked: true,
  });
  if (devInternSignIn !== "signed_in") return devInternSignIn;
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
    return code === 0 && storedGitHubSignIn(workspaceDir) === "usable" ? "connected" : "failed";
  } catch (error) {
    if (isPromptAbort(error)) throw error;
    run.log(`❌ GitHub sign-in failed: ${(error as Error).message}`);
    return "failed";
  }
}

/**
 * Ask how to connect GitHub and run the sign-in when chosen. A sign-in that
 * fails asks again, so a token stays one answer away. A skipped DevIntern
 * sign-in leaves GitHub for later; one skipped earlier in this run is replaced
 * by "after setup" in the menu.
 *
 * @param optional - GitHub is only for pull requests, not the tracker
 * @returns `oauth` when the workspace now signs in with GitHub, else how to ask
 *   for a token: `paste` while a revoked sign-in is stored, otherwise `token`;
 *   `later` when the sign-in was skipped
 */
async function chooseGitHubCredential(
  run: PromptRun,
  workspaceDir: string,
  relayUrl: string,
  optional: boolean,
): Promise<GitHubCredentialChoice> {
  const stored = storedGitHubSignIn(workspaceDir);
  if (stored === "usable") {
    run.log("   Using the saved GitHub sign-in.");
    return "oauth";
  }
  const token = stored === "revoked" ? "paste" : "token";
  if (stored === "revoked") {
    run.log("   The saved GitHub sign-in expired or was revoked.");
  }
  if (
    run.deps.noRelay ||
    !run.deps.githubSignIn ||
    (await githubOAuthSupport(relayUrl)) !== "yes"
  ) {
    if (stored === "revoked") {
      run.log("   Run `devintern worker connect github` to sign in again, or paste a token.");
    }
    return token;
  }
  const reject = createPromptAttempts("GitHub connection");
  for (;;) {
    run.log("\nHow should DevIntern connect to GitHub?");
    if (run.signInSkipped) {
      run.log("   1. Connect it after setup (it needs the sign-in you skipped)");
    } else {
      run.log("   1. Sign in with GitHub (recommended; pull requests will appear as your account,");
      run.log("      marked “with DevIntern AI”)");
    }
    run.log(
      token === "paste"
        ? "   2. Use a token (paste one)"
        : "   2. Use a token (your GitHub CLI token, or paste one)",
    );
    const answer = (await run.prompt("Enter 1 or 2 [1]: ")).trim();
    if (answer === "2") return token;
    if (answer !== "" && answer !== "1") {
      run.log(`❌ Invalid choice: '${answer}'. Enter 1 or 2.`);
      reject();
      continue;
    }
    const result = await signIn(run, workspaceDir, relayUrl);
    if (result === "connected") return "oauth";
    if (result === "skipped") {
      if (!optional) run.connectTrackerLater = true;
      run.log(
        optional
          ? "   GitHub is not connected yet; connect it later to open pull requests."
          : "   GitHub is not connected yet; connect it after setup.",
      );
      return "later";
    }
    run.log("   GitHub is not connected yet.");
    reject("GitHub did not connect; run `devintern worker init` again, or use a token");
  }
}

/** The wizard's GitHub connection for this run. */
export function githubWizardConnect(
  run: PromptRun,
  options: { optional?: boolean } = {},
): GitHubWizardConnect {
  return () => {
    const workspaceDir = run.workspaceDir || resolveWorkspaceDir();
    const relayUrl = resolveRelayUrl({
      ...parseEnvFile(workspaceEnvPath(workspaceDir)),
      ...process.env,
    });
    return chooseGitHubCredential(run, workspaceDir, relayUrl, options.optional ?? false);
  };
}
