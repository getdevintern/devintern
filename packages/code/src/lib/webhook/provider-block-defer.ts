/**
 * Webhook server side of a provider network block: hold the event until a
 * harness can run again, without counting a failure or a usage limit.
 */

import { ProviderBlockedError } from "@devintern/agent-harness";

import { ensureWorkerFailover, getWorkerFailover } from "../worker/failover";
import { harnessChainBlockedUntil, providerBlockedMessage } from "../worker/harness-block";
import { reviewQueue, runtime } from "./runtime";

/**
 * @throws {ProviderBlockedError} When no harness can run and a network block
 *   is why. Carries no harness name: the block is already recorded.
 */
export function throwIfChainNetworkBlocked(): void {
  const reason = providerBlockedMessage();
  if (reason) throw new ProviderBlockedError(reason);
}

/**
 * Pick the harness for one in-process event before any of its steps runs.
 * A cooldown that ends while a fallback is usable fires no timer, so without
 * this the event would stay on the fallback. Call it once per event, so the
 * event's steps do not move to another harness halfway.
 *
 * @throws {ProviderBlockedError} See {@link throwIfChainNetworkBlocked}
 */
export function selectHarnessForEvent(): void {
  const failover = getWorkerFailover();
  failover?.refreshQuotas();
  // refreshQuotas does nothing without a persisted queue.
  failover?.manager.ensureAvailableActive();
  throwIfChainNetworkBlocked();
}

/**
 * For a network block: keep the event's row pending, cool down the refused
 * harness and run the event again, at once when another harness is usable and
 * otherwise when the first one becomes usable.
 *
 * @param error - Caught error; `harnessName` is set when the block is not recorded yet
 * @param eventId - Persisted queue event id, if any
 * @param rerun - Process the event again
 * @returns False, doing nothing, when `error` is not a network block
 */
export function deferIfProviderBlocked(
  error: unknown,
  eventId: string | undefined,
  rerun: () => Promise<void>,
): boolean {
  if (!(error instanceof ProviderBlockedError)) return false;
  if (eventId) runtime.queue?.requeuePending(eventId);
  const failover = ensureWorkerFailover();
  if (error.harnessName) failover.reportProviderBlocked(error.harnessName);
  const enqueue = () => {
    reviewQueue.add(rerun).catch((cause) => {
      console.error("❌ Error reprocessing deferred webhook event:", cause);
    });
  };
  const usableAt = harnessChainBlockedUntil(failover);
  if (usableAt === undefined) {
    enqueue();
  } else {
    console.warn(`🚧 ${error.message} Retrying this event at ${new Date(usableAt).toISOString()}.`);
    setTimeout(enqueue, Math.max(0, usableAt - Date.now()));
  }
  return true;
}
