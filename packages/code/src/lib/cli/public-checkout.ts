/**
 * The automated per-task run's side of Free for public repositories: the
 * checkout it runs in must be public.
 */

import { basename } from "path";

import type { LicenseCheckResult } from "@devintern/license-check";
import { PRManager } from "../code-host/manager";
import type { RepositoryVisibility } from "../code-host/shared";
import { publicReposOnlyMessage } from "../worker/repo-access";

/**
 * Turn a `public-repos` result into a denial unless the checkout's repository
 * is confirmed public. Other results are left as they are.
 *
 * @param result - Outcome of the license check, updated in place
 * @param visibility - Repository visibility lookup (tests)
 */
export async function requireEligibleCheckout(
  result: LicenseCheckResult,
  visibility: () => Promise<RepositoryVisibility | undefined> = () =>
    new PRManager().getRepositoryVisibility(),
): Promise<void> {
  if (!result.valid || result.scope !== "public-repos") return;
  if ((await visibility()) === "public") return;
  result.valid = false;
  result.source = "none";
  result.message = publicReposOnlyMessage(process.env.GITHUB_REPO || basename(process.cwd()));
}
