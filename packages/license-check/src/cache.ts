/**
 * The last-known-good entitlement, honored for a 72-hour grace window when a
 * server needed for the check cannot be reached.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SupabaseAuthConfig } from "@devintern/auth";
import type { EntitlementSource } from "@getdevintern/license-policy";
import type { LicenseCheckResult } from "./index";

/** How long a cached last-known-good entitlement is honored when the license server is unreachable. */
const GRACE_WINDOW_MS = 72 * 60 * 60 * 1000;

interface CachedEntitlement {
  productKey: string;
  automation: boolean;
  source: "license-key" | "entitlement";
  entitlementSource?: EntitlementSource;
  checkedAt: string;
}

/** Cache lives next to the auth session file so it shares that directory's lifecycle. */
function cacheFilePath(config: SupabaseAuthConfig): string {
  return join(dirname(config.sessionFilePath), "license-cache.json");
}

/** Best-effort write of the last successful check; failures are ignored. */
export function writeCachedEntitlement(
  config: SupabaseAuthConfig,
  entry: Omit<CachedEntitlement, "checkedAt">,
): void {
  try {
    const path = cacheFilePath(config);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ ...entry, checkedAt: new Date().toISOString() }), "utf8");
  } catch {
    // cache is best-effort
  }
}

/** Best-effort removal of the cache after a definitive denial. */
export function clearCachedEntitlement(config: SupabaseAuthConfig): void {
  try {
    const path = cacheFilePath(config);
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // cache is best-effort
  }
}

/**
 * Reads a cached entitlement if it matches the request and is inside the
 * grace window. Returns `null` otherwise. A cached `public-repos` entry is
 * returned only to callers that enforce that scope.
 */
export function readCachedEntitlement(
  config: SupabaseAuthConfig,
  productKey: string,
  automation: boolean,
  allowPublicRepos = false,
): CachedEntitlement | null {
  try {
    const raw = readFileSync(cacheFilePath(config), "utf8");
    const cached = JSON.parse(raw) as CachedEntitlement;
    if (cached.productKey !== productKey) return null;
    // A cache written for an automation check also covers non-automation
    // checks, but not the other way around.
    if (cached.entitlementSource === "public-repos") {
      if (!allowPublicRepos) return null;
    } else if (automation && !cached.automation) return null;
    const age = Date.now() - new Date(cached.checkedAt).getTime();
    if (!Number.isFinite(age) || age < 0 || age > GRACE_WINDOW_MS) return null;
    return cached;
  } catch {
    return null;
  }
}

function graceEnd(checkedAt: string): string | undefined {
  const checked = Date.parse(checkedAt);
  return Number.isFinite(checked) ? new Date(checked + GRACE_WINDOW_MS).toISOString() : undefined;
}

/** Builds the grace-mode success result from a cached entitlement. */
export function graceResult(cached: CachedEntitlement, cause: string): LicenseCheckResult {
  const checkedDate = cached.checkedAt.slice(0, 10);
  return {
    valid: true,
    source: "grace",
    scope: cached.entitlementSource === "public-repos" ? "public-repos" : "all",
    entitlementSource: cached.entitlementSource,
    graceEndsAt: graceEnd(cached.checkedAt),
    message:
      `License server unreachable (${cause}). ` +
      `Using cached entitlement from ${checkedDate}; valid for up to 72 hours after the last successful check.`,
  };
}
