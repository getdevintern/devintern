/** The license gate of `devintern worker add`. */

import { checkLicense } from "@devintern/license-check";

import { loadSupabaseConfig } from "../cli/bootstrap";
import type { CommandFailure } from "../cli/command-failure";
import { publicReposOnlyMessage } from "../worker/repo-access";
import { findRepo } from "./config";
import type { WorkspaceConfig } from "./config";
import { applyWorkspaceProcessEnv } from "./env";
import { workspaceCodeStateDir } from "./paths";
import { lookupWorkspaceRepoVisibility } from "./repo-access-setup";

/**
 * Enforce the same automation entitlement the worker daemon requires, and
 * report the outcome with the daemon's wording.
 *
 * @param repoName - Repository the task runs on; under Free for public
 *   repositories it must be public
 * @returns The refusal, or null when automation is allowed
 */
export async function checkAutomationAccess(
  selectedDir: string,
  log: (message: string) => void,
  config: WorkspaceConfig,
  repoName: string | undefined,
): Promise<CommandFailure | null> {
  applyWorkspaceProcessEnv(selectedDir);
  const licenseResult = await checkLicense({
    productKey: "devintern/code",
    supabaseConfig: loadSupabaseConfig(workspaceCodeStateDir(selectedDir)),
    requireAutomation: true,
    allowTrial: true,
    allowPublicRepos: true,
  });
  if (!licenseResult.valid) {
    return {
      code: "not_entitled",
      message: "License check failed",
      hints: [`   ${licenseResult.message}`],
    };
  }
  if (licenseResult.source === "grace") log(`⚠️  ${licenseResult.message}`);
  else if (licenseResult.source === "trial") log(`⏳ ${licenseResult.message}`);
  else if (licenseResult.source === "license-key" || licenseResult.source === "entitlement") {
    log(`✅ ${licenseResult.message}`);
  }
  // A resumed key with no row is reported as not found by the resume itself.
  const repo = repoName ? findRepo(config, repoName) : undefined;
  if (
    licenseResult.scope === "public-repos" &&
    repo &&
    (await lookupWorkspaceRepoVisibility(config, repo, selectedDir)) !== "public"
  ) {
    return {
      code: "not_entitled",
      message: "License check failed",
      hints: [`   ${publicReposOnlyMessage(repo.name)}`],
    };
  }
  return null;
}
