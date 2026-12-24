/**
 * The result when someone is signed in but the sign-in server cannot be
 * reached to confirm it: not the same as being signed out.
 */

import { graceResult, readCachedEntitlement } from "./cache";
import type { LicenseCheckOptions, LicenseCheckResult } from "./index";

/**
 * Honor the cached entitlement inside the grace window; otherwise fail with a
 * retryable result.
 *
 * @param options - The license check being resolved.
 * @param reason - Why the sign-in server gave no answer.
 */
export function authUnavailableResult(
  options: LicenseCheckOptions,
  reason: string,
): LicenseCheckResult {
  const { productKey, supabaseConfig, requireAutomation = false } = options;
  const cause = `sign-in server: ${reason}`;
  console.warn(`⚠️  Could not reach the sign-in server: ${reason}`);
  const cached = readCachedEntitlement(
    supabaseConfig,
    productKey,
    requireAutomation,
    options.allowPublicRepos,
  );
  if (cached) return graceResult(cached, cause);
  return {
    valid: false,
    source: "none",
    message:
      `Could not reach the sign-in server (${reason}), so your license could not be checked. ` +
      "The check will be retried. If this keeps happening, check this machine's network connection.",
    retryable: true,
    authUnavailable: true,
  };
}
