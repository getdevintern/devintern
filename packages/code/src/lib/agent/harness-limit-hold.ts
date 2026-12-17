/**
 * Harnesses that hit a usage limit after finishing their output.
 *
 * Such a limit does not throw: the finished stage is accepted and the run
 * continues with its deterministic steps. The limit still has to be recorded,
 * here for this process (no further agent session starts on the harness) and,
 * in a worker child, in the hint file the parent reads when the child exits.
 */

import { resetHintToMs, UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness, detectUsageLimit } from "@devintern/agent-harness";
import { isWorkerChild, writeUsageLimitHint } from "../worker/usage-limit-protocol";

type UsageLimit = ReturnType<typeof detectUsageLimit>;

const held = new Map<string, { usage: UsageLimit; untilMs: number }>();

/**
 * Record that `harness` is out of quota although its last session completed.
 *
 * @param harness - Harness that printed the limit message
 * @param usage - The detected limit, with its reset hint when there was one
 */
export function holdLimitedHarness(harness: Pick<AgentHarness, "name">, usage: UsageLimit): void {
  const now = Date.now();
  // Without a parsable reset time the hold lasts for the rest of the process.
  held.set(harness.name, { usage, untilMs: resetHintToMs(usage.resetsAt, now) ?? Infinity });
  if (!isWorkerChild()) return;
  try {
    writeUsageLimitHint(new UsageLimitError(usage.resetsAt, usage.period));
  } catch (error) {
    console.warn(`⚠️  Could not report the usage limit to the worker: ${(error as Error).message}`);
  }
}

/** The limit still holding `harness` back, if any. */
export function heldUsageLimit(harness: Pick<AgentHarness, "name">): UsageLimit | undefined {
  const entry = held.get(harness.name);
  if (!entry) return undefined;
  if (entry.untilMs > Date.now()) return entry.usage;
  held.delete(harness.name);
  return undefined;
}

/** Drop every hold (tests). */
export function resetHeldUsageLimits(): void {
  held.clear();
}
