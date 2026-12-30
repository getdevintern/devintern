/** Asking the relay to drop a Sentry installation of the signed-in account. */

import { withTimeout } from "./oauth-relay-common";
import { connectRequest, relayResponseError } from "./state";

/**
 * Delete the relay's record of an installation, with the refresh token hashes
 * and the event route it keeps. It does not uninstall the integration in Sentry.
 *
 * @returns False when the account had nothing registered for the installation
 * @throws When the relay cannot be reached, refuses, or does not confirm it
 */
export async function disconnectSentryApp(
  installationId: string,
  options: { accessToken: string; relayUrl: string; fetchImpl?: typeof fetch },
): Promise<boolean> {
  const response = await connectRequest(
    options.accessToken,
    { action: "disconnect-sentry-app", installationId },
    { relayUrl: options.relayUrl, fetchImpl: withTimeout(options.fetchImpl) },
  );
  if (!response.ok) throw await relayResponseError(response);
  const data = (await response.json().catch(() => null)) as { removed?: unknown } | null;
  if (typeof data?.removed !== "boolean") {
    throw new Error("the relay returned an invalid answer");
  }
  return data.removed;
}
