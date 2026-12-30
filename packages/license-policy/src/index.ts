/**
 * Pure DevIntern licensing policy and Polar license-key validation.
 *
 * This package is zero-dependency and uses only `fetch`, so the public CLI,
 * private website, and Cloudflare workers can share one entitlement table.
 */

const POLAR_API_BASE = "https://api.polar.sh/v1";

/**
 * Polar API version sent with license validation. Unversioned requests float
 * to Polar's newest version on its cutover dates, which can change request and
 * response shapes under installed CLIs. Upgrade by bumping this deliberately.
 */
export const POLAR_API_VERSION = "2026-10";

/**
 * Time limit for one license request, including reading the response. A server
 * that accepts the connection and never answers then counts as unreachable.
 */
export const LICENSE_REQUEST_TIMEOUT_MS = 15_000;

export const POLAR_ORGANIZATION_ID = "64a2bf56-c294-40f7-8971-39d32da0c254";

/**
 * `public-repos` is the free tier: unattended runs on public repositories
 * only, so it is not an automation source.
 */
export type EntitlementSource = "solo-automation" | "team-automation" | "public-repos";

/**
 * Entitlement sources that qualify for unattended automation. Under FSL,
 * interactive use is free; only the worker / unattended execution requires a
 * license, so every source is an automation source.
 */
const AUTOMATION_SOURCES: ReadonlySet<EntitlementSource> = new Set([
  "solo-automation",
  "team-automation",
]);

/** Whether an entitlement source qualifies for unattended automation. */
export function isAutomationSource(source: EntitlementSource | undefined): boolean {
  return source !== undefined && AUTOMATION_SOURCES.has(source);
}

/**
 * Polar license-key benefit IDs that grant unattended automation, tagged with
 * the entitlement source for reporting. Under FSL interactive use is free, so
 * only automation benefits are listed. The Solo subscriptions (monthly and
 * yearly) and the retired Supporter one-time license share one
 * `solo-automation` benefit; the Team and Business subscriptions (monthly and
 * yearly) share one reusable `team-automation` benefit.
 */
const ALLOWED_BENEFITS: Record<string, Array<{ id: string; source: EntitlementSource }>> = {
  "devintern/code": [
    { id: "d15d2b30-390b-45e3-8adf-b6e32080b704", source: "solo-automation" }, // Solo (subscription) and retired Supporter (one-time)
    { id: "5d9628d5-2ee8-44eb-9b32-f75c4c4daf0a", source: "team-automation" }, // Team/Business (subscription)
  ],
};

/**
 * Returns Polar benefit IDs and SKU sources permitted for a product key.
 *
 * @param productKey - Product identifier, e.g. `"devintern/pm"` or `"devintern/code"`.
 * @returns Allowed benefits for the product, or an empty array when the key is unknown.
 */
export function getAllowedBenefits(
  productKey: string,
): Array<{ id: string; source: EntitlementSource }> {
  return ALLOWED_BENEFITS[productKey.toLowerCase().trim()] ?? [];
}

/**
 * Returns only the Polar benefit UUIDs allowed for a product key.
 *
 * @param productKey - Product identifier, e.g. `"devintern/pm"` or `"devintern/code"`.
 * @returns Benefit IDs from {@link getAllowedBenefits}.
 */
export function getAllowedBenefitIds(productKey: string): string[] {
  return getAllowedBenefits(productKey).map((benefit) => benefit.id);
}

interface PolarValidateResponse {
  status: string;
  benefit_id?: string;
  customer_id?: string;
}

export interface ValidatedPolarKey {
  valid: boolean;
  benefitId?: string;
  /** Polar customer id — the durable customer identity for hosted services. */
  customerId?: string;
}

/**
 * Validates a Polar license key via the public customer-portal API.
 *
 * Stateless and secretless: any runtime holding just the key can validate it.
 *
 * @param key - License key to validate (from `LICENSE_KEY` or CLI flag).
 * @param options - `timeoutMs` replaces {@link LICENSE_REQUEST_TIMEOUT_MS}.
 * @returns Whether Polar granted the key, plus the benefit and customer ids when present.
 * @throws {Error} When Polar returns a non-404 HTTP error, or gives no complete
 *   answer within the time limit.
 */
export async function validatePolarLicenseKey(
  key: string,
  options: { timeoutMs?: number } = {},
): Promise<ValidatedPolarKey> {
  const timeoutMs = options.timeoutMs ?? LICENSE_REQUEST_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await requestPolarValidation(key, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(`Polar license validation timed out after ${timeoutMs / 1000} seconds`, {
      cause: error,
    });
  }
}

/** The request behind {@link validatePolarLicenseKey}; `signal` also covers the body. */
async function requestPolarValidation(
  key: string,
  signal: AbortSignal,
): Promise<ValidatedPolarKey> {
  const response = await fetch(`${POLAR_API_BASE}/customer-portal/license-keys/validate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Polar-Version": POLAR_API_VERSION,
    },
    body: JSON.stringify({
      key,
      organization_id: POLAR_ORGANIZATION_ID,
    }),
    signal,
  });

  if (response.status === 404) {
    return { valid: false };
  }
  if (!response.ok) {
    throw new Error(`Polar license validation failed (${response.status})`);
  }

  const data = (await response.json()) as PolarValidateResponse;

  return {
    valid: data.status === "granted",
    benefitId: data.benefit_id,
    customerId: data.customer_id,
  };
}
