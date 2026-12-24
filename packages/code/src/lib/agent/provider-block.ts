import { ProviderBlockedError } from "@devintern/agent-harness";
import type { AgentHarness, HarnessLimitExit } from "@devintern/agent-harness";

/** The error for a failed run the provider refused the network of, else undefined. */
export function providerBlockedError(
  harness: Pick<AgentHarness, "name" | "classifyProviderBlock">,
  exit: HarnessLimitExit,
): ProviderBlockedError | undefined {
  const message = harness.classifyProviderBlock?.(exit);
  return message ? new ProviderBlockedError(message, { harnessName: harness.name }) : undefined;
}

/** @throws {ProviderBlockedError} When {@link providerBlockedError} finds one. */
export function throwIfProviderBlocked(
  harness: Pick<AgentHarness, "name" | "classifyProviderBlock">,
  exit: HarnessLimitExit,
): void {
  const error = providerBlockedError(harness, exit);
  if (error) throw error;
}
