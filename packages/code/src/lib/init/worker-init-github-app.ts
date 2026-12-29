/**
 * The GitHub App part of the `devintern worker init` sign-in step, and whether
 * the workspace can call the GitHub API at all.
 */

import { hasGitHubAppCredentials, loadGitHubAppRecord } from "../code-host/github/app-setup";
import { hasGitHubPrCredential } from "../code-host/github/auth";
import { PRManager } from "../code-host/index";
import { publicReposOnlyMessage } from "../worker/repo-access";
import { loadWorkspaceConfig } from "../workspace/config";
import type { WorkspaceConfig } from "../workspace/config";
import { parseEnvFile } from "../workspace/env";
import { gitHubRepoRunEnvs } from "../workspace/github-run-envs";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";
import { signInListedAtEnd } from "./worker-init-activation";
import { FINISH_GITHUB_PAIRING_COMMAND } from "./worker-init-github-app-wait";
import type { GitHubAppOutcome, PromptRun, SetupRun } from "./worker-init-run";

/**
 * GitHub App (@mentions), the last part of the sign-in step. Relay-backed
 * workspaces use the central App (installed during relay pairing) and keep
 * GitHub API access local through GITHUB_TOKEN; a customer-owned App is the
 * advanced no-relay path for air-gapped/direct installations only. Flags mode
 * leaves it to relay pairing (`worker login`, `worker connect`).
 */
export async function githubAppStep(run: SetupRun): Promise<boolean> {
  if (run.input === "flags") return true;
  let githubRepo: string | null = null;
  try {
    githubRepo = await (run.deps.detectGithubRepo ?? detectGitHubRepo)();
  } catch {
    githubRepo = null;
  }
  if (!githubRepo) {
    if (!signInListedAtEnd(run)) {
      run.log("   No GitHub remote detected; skipping the GitHub App step.");
    }
    run.outcome.githubApp = "unavailable";
  } else {
    // A pending pairing (Enter skipped the App wait) is still the relay path:
    // the App install address it printed is the next step. A relay attempt
    // that ended any other way (installed, expired, failed) is still relay
    // mode even though its address can no longer be finished with --status.
    run.outcome.githubApp =
      run.outcome.relayConnected || run.outcome.relayConnect !== "skipped"
        ? relayGitHubApp(run, run.workspaceDir, githubRepo)
        : run.deps.noRelay
          ? noRelayGitHubApp(run, githubRepo)
          : unpairedGitHubApp(run);
  }
  return true;
}

async function detectGitHubRepo(): Promise<string | null> {
  try {
    const detected = await new PRManager().detectRepository();
    return detected.platform === "github" ? detected.repository : null;
  } catch {
    return null;
  }
}

/**
 * Whether the workspace resolves any GitHub PR credential (token, sign-in, or
 * App), in the workspace environment or in that of a registered repository's
 * runs (repo and team env layers included).
 */
export function workspaceHasGitHubAccess(workspaceDir: string): boolean {
  let config: WorkspaceConfig | undefined;
  try {
    config = loadWorkspaceConfig(workspaceConfigPath(workspaceDir));
  } catch {
    // Missing or invalid workspace.toml: only the workspace environment is known.
  }
  if (
    config &&
    gitHubRepoRunEnvs(config, workspaceDir, process.env).some((env) => hasGitHubPrCredential(env))
  ) {
    return true;
  }
  return hasGitHubPrCredential({
    ...process.env,
    ...parseEnvFile(workspaceEnvPath(workspaceDir)),
    DEVINTERN_WORKSPACE_DIR: workspaceDir,
  });
}

/** Not signed in, so not paired: the sign-in is the next step, not an App of one's own. */
function unpairedGitHubApp(ctx: PromptRun): GitHubAppOutcome {
  if (!hasGitHubAppCredentials()) return "skipped";
  ctx.log("✅ GitHub App credentials found in the environment; the worker uses that App.");
  return "existing";
}

/** `--no-relay` path: only a customer-owned App can deliver @mentions. */
function noRelayGitHubApp(ctx: PromptRun, githubRepo: string): GitHubAppOutcome {
  ctx.log(`   GitHub App on ${githubRepo} (advanced no-relay mode)`);
  if (hasGitHubAppCredentials()) {
    ctx.log("✅ Customer-owned GitHub App credentials found in the environment.");
    ctx.log("   The worker will use that App for polling, @mentions, and GitHub API calls.");
    return "existing";
  }
  ctx.log("   Relay is not connected, so the hosted DevIntern App cannot deliver events here.");
  if (workspaceHasGitHubAccess(ctx.workspaceDir)) {
    ctx.log("   GitHub access still supports task PRs and review polling on the worker's own PRs.");
  } else {
    ctx.log(
      "   No GitHub access is configured yet: branches push, but pull requests cannot be opened.",
    );
    ctx.log(
      `   Add it with \`devintern worker connect github\`, or set GITHUB_TOKEN in ${workspaceEnvPath(ctx.workspaceDir)}.`,
    );
  }
  ctx.log("   For air-gapped @mentions or direct webhooks, configure a customer-owned GitHub App");
  ctx.log("   with GITHUB_APP_ID plus GITHUB_APP_PRIVATE_KEY_PATH/BASE64.");
  return "skipped";
}

/** Relay path: verify the central DevIntern App installation for this repo. */
function relayGitHubApp(
  ctx: PromptRun,
  workspaceDir: string,
  githubRepo: string,
): GitHubAppOutcome {
  ctx.log(`   DevIntern AI GitHub App on ${githubRepo} (@mentions)`);
  if (workspaceHasGitHubAccess(workspaceDir)) {
    ctx.log(
      "   The central App delivers events through the relay; your GitHub credential remains local",
    );
    ctx.log("   and handles GitHub API reads/writes. No App ID or private key is needed here.");
  } else {
    ctx.log("   The central App delivers events through the relay, but no GitHub credential is");
    ctx.log("   configured for GitHub API reads/writes yet. Add one with");
    ctx.log(
      `   \`devintern worker connect github\`, or set GITHUB_TOKEN in ${workspaceEnvPath(workspaceDir)}.`,
    );
    ctx.log("   No App ID or private key is needed here.");
  }
  const existing = loadGitHubAppRecord(workspaceDir, githubRepo);
  if (
    existing?.enabled &&
    existing.repo === githubRepo.toLowerCase() &&
    typeof existing.installationId === "number" &&
    typeof existing.repositoryId === "number"
  ) {
    ctx.log(
      `✅ GitHub App already verified for ${existing.repo} (${existing.connectedAt ?? "unknown date"}).`,
    );
    return "existing";
  }
  if (ctx.githubAppPrivate?.includes(githubRepo.toLowerCase())) {
    ctx.githubAppPrivateCheckout = githubRepo;
    ctx.log(`   ${publicReposOnlyMessage(githubRepo)}`);
    return "skipped";
  }
  ctx.log("   No verified GitHub App pairing was recorded.");
  // A completed pairing that granted other repositories: name what is missing
  // rather than sending the user to a generic fresh connect.
  if (ctx.githubAppMissing && ctx.githubAppMissing.length > 0) {
    ctx.log(`   The App installation did not grant: ${ctx.githubAppMissing.join(", ")}.`);
    ctx.log(
      "   Add them to the App installation, then run `devintern worker connect github` again.",
    );
    ctx.log("   The relay verifies the installation before it enables event routing.");
    return "skipped";
  }
  // Only an Enter-skipped wait leaves a recording that `connect --status` can
  // finish; an expired/failed wait, or one that verified other repositories,
  // needs a fresh `connect github` pairing.
  if (ctx.githubAppUrl && ctx.githubAppWait === "skipped") {
    ctx.log(
      `   Approve the App at ${ctx.githubAppUrl}, then run \`${FINISH_GITHUB_PAIRING_COMMAND}\`.`,
    );
  } else {
    // The relay paired other repositories, not this checkout's one: one
    // connect run prints its install address and waits for it.
    ctx.log(
      "   Run `devintern worker connect github`: it prints the App install address and waits for it.",
    );
  }
  ctx.log("   The relay verifies the installation before it enables event routing.");
  return "skipped";
}
