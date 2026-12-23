/**
 * The scope of the license this process runs under. Free for public
 * repositories (`public-repos`) limits unattended runs to public repositories
 * and keeps the PR attribution footer on.
 */

import type { LicenseScope } from "@devintern/license-check";
import { parsePrAttribution } from "../code-host/shared";

/** Hands a `public-repos` scope from the worker to its task subprocesses. */
export const LICENSE_SCOPE_ENV = "DEVINTERN_LICENSE_SCOPE";

/**
 * Scope verified by this process. Kept here as well as in the env, so editing a
 * `.env` file cannot lift the restriction.
 */
let verifiedScope: LicenseScope | undefined;
let attributionNoticeLogged = false;

/**
 * Record the scope of a valid license check, for this process and its
 * subprocesses.
 */
export function setLicenseScope(scope: LicenseScope | undefined): void {
  verifiedScope = scope ?? "all";
  applyLicenseScopeEnv(process.env);
}

/** Forget the verified scope (tests). */
export function resetLicenseScopeForTests(): void {
  verifiedScope = undefined;
  attributionNoticeLogged = false;
  delete process.env[LICENSE_SCOPE_ENV];
}

/**
 * Write the verified scope into a subprocess env, over whatever the env layers
 * carried. Without a verified scope the inherited value stays.
 */
export function applyLicenseScopeEnv(env: Record<string, string | undefined>): void {
  if (verifiedScope === "public-repos") env[LICENSE_SCOPE_ENV] = verifiedScope;
  else if (verifiedScope === "all") delete env[LICENSE_SCOPE_ENV];
}

/** Whether unattended runs are limited to public repositories. */
export function isPublicReposScope(): boolean {
  return (verifiedScope ?? process.env[LICENSE_SCOPE_ENV]) === "public-repos";
}

/**
 * Whether PR/MR bodies carry the attribution footer: `PR_ATTRIBUTION`, except
 * under the `public-repos` scope, where the footer is mandatory.
 */
export function resolvePrAttribution(): boolean {
  const configured = parsePrAttribution(process.env.PR_ATTRIBUTION);
  if (configured || !isPublicReposScope()) return configured;
  if (!attributionNoticeLogged) {
    attributionNoticeLogged = true;
    console.log(
      "ℹ️  pr_attribution / PR_ATTRIBUTION is ignored on Free for public repositories; " +
        "the PR footer stays on.",
    );
  }
  return true;
}
