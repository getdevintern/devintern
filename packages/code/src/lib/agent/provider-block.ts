import { ProviderBlockedError, UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness, HarnessLimitExit } from "@devintern/agent-harness";
import { isWorkerChild } from "../worker/usage-limit-protocol";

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

/**
 * A harness that cannot run right now (usage limit or provider network block).
 * Best-effort passes rethrow these instead of carrying on without the agent.
 */
export function isHarnessDeferralError(
  error: unknown,
): error is UsageLimitError | ProviderBlockedError {
  return error instanceof UsageLimitError || error instanceof ProviderBlockedError;
}

/**
 * Whether a task run ended by this error is deferred, so its recorded work must
 * stay resumable. A network block defers only a worker child; in a run a person
 * started it is an ordinary failure.
 */
export function defersTaskRun(error: unknown): error is UsageLimitError | ProviderBlockedError {
  return (
    isHarnessDeferralError(error) && (!(error instanceof ProviderBlockedError) || isWorkerChild())
  );
}
