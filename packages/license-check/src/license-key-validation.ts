/** Asks Polar, then devintern.com, whether a license key is valid. */

import { fetchWithTimeout } from "@devintern/utils";
import { validatePolarLicenseKey } from "@getdevintern/license-policy";
import type { ValidatedPolarKey } from "@getdevintern/license-policy";

interface KeyValidationOptions {
  /** Base URL of the devintern.com API. */
  apiBase: string;
  /** Time limit for each request in ms. */
  timeoutMs: number;
}

/**
 * Validates a key through devintern.com, which runs the same keyless Polar
 * check from its own network. Used when the direct request fails: Polar's
 * edge answers some hosting-provider IP ranges (DigitalOcean, for one) with a
 * Cloudflare 403 that says nothing about the key.
 *
 * @throws {Error} When devintern.com is unreachable or does not give a verdict.
 */
async function validateKeyViaWebsite(
  key: string,
  { apiBase, timeoutMs }: KeyValidationOptions,
): Promise<ValidatedPolarKey> {
  const response = await fetchWithTimeout(
    `${apiBase}/api/license/validate-key`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key }),
    },
    timeoutMs,
  );
  const body = (await response.json().catch(() => null)) as {
    valid?: unknown;
    benefitId?: unknown;
  } | null;
  if (!response.ok || typeof body?.valid !== "boolean") {
    throw new Error(`devintern.com license validation failed (${response.status})`);
  }
  return {
    valid: body.valid,
    benefitId: typeof body.benefitId === "string" ? body.benefitId : undefined,
  };
}

/**
 * Validates a key with Polar directly, then through devintern.com when Polar
 * fails without a verdict (blocked, 5xx, network error, timeout). A definitive answer
 * from either one wins.
 *
 * @throws {Error} When neither gives a verdict; the message names both causes.
 */
export async function validateLicenseKey(
  key: string,
  options: KeyValidationOptions,
): Promise<ValidatedPolarKey> {
  try {
    return await validatePolarLicenseKey(key, { timeoutMs: options.timeoutMs });
  } catch (polarError) {
    const polarMessage = polarError instanceof Error ? polarError.message : String(polarError);
    try {
      return await validateKeyViaWebsite(key, options);
    } catch (websiteError) {
      const websiteMessage =
        websiteError instanceof Error ? websiteError.message : String(websiteError);
      throw new Error(`${polarMessage}; ${websiteMessage}`, { cause: polarError });
    }
  }
}
