/**
 * Harnesses that hit a usage limit after finishing their output.
 *
 * Such a limit does not throw: the finished stage is accepted and the run
 * continues with its deterministic steps. The limit still has to be recorded,
 * here for this process (no further agent session starts on the harness) and
 * with whoever owns failover: in a worker child the hint file the parent reads
 * when the child exits, in a long-lived process its own failover controller.
 */

import { parseHarnessList, UsageLimitError } from "@devintern/agent-harness";
import type { AgentHarness, detectUsageLimit, UsageLimitSource } from "@devintern/agent-harness";
import { getWorkerFailover } from "../worker/failover";
import {
  isWorkerChild,
  usageLimitRetryAt,
  writeStepHarnessSuccess,
  writeUsageLimitHint,
} from "../worker/usage-limit-protocol";
import { UNCONFIRMED_LIMIT_MS } from "../worker/usage-limit-state";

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
  const source: UsageLimitSource = usage.source ?? "text";
  const hint = {
    ...(usage.resetsAt ? { resetsAt: usage.resetsAt } : {}),
    ...(usage.period ? { period: usage.period } : {}),
    source,
  };
  // With its own failover, the process holds for the recorded window.
  // Otherwise the same rule applies here: a limit read from text is held
  // briefly, because it may be a quote.
  const failover = isWorkerChild() ? null : getWorkerFailover();
  const untilMs = failover
    ? failover.recordLimit(harness.name, hint)
    : Math.min(
        usageLimitRetryAt(hint, now),
        source === "text" ? now + UNCONFIRMED_LIMIT_MS : Infinity,
      );
  held.set(harness.name, { usage, untilMs });
  if (!isWorkerChild()) return;
  try {
    // The parent charges a plain hint to the harness it pinned this child to.
    const pinned = process.env.AGENT_HARNESS;
    const isStepHarness = pinned && parseHarnessList(pinned)[0] !== harness.name;
    writeUsageLimitHint(
      new UsageLimitError(usage.resetsAt, usage.period, source),
      isStepHarness ? harness.name : undefined,
    );
  } catch (error) {
    console.warn(`⚠️  Could not report the usage limit to the worker: ${(error as Error).message}`);
  }
}

/**
 * Report that a pipeline step completed on `harness`, which is not the run's
 * own, so its quota works. Nobody else can: the worker only sees whether the
 * run succeeded on the harness it pinned.
 *
 * @param harness - Canonical harness name
 */
export function reportStepHarnessSuccess(harness: string): void {
  // The session printed its answer and then hit the limit.
  if (heldUsageLimit({ name: harness })) return;
  if (!isWorkerChild()) {
    getWorkerFailover()?.recordSuccess(harness);
    return;
  }
  try {
    writeStepHarnessSuccess(harness);
  } catch (error) {
    console.warn(
      `⚠️  Could not report a completed step to the worker: ${(error as Error).message}`,
    );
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
