/**
 * Results of completed delivery steps that publish reads: auto-review's open
 * findings, verify's out-of-repository remaining work, and the undeclared
 * deviations it found from an approved plan. Saved next to the
 * task's summary files after every step, so a delivery resumed after a usage
 * limit can skip those steps without dropping what they reported.
 */

import { readFileSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import type { DeliveryBriefing } from "../agent/delivery-summary";
import type { AutoReviewOutcome } from "../agent/run-harness-git";
import type { RemainingWorkItem } from "../agent/verify-scope";
import { runContext } from "../cli/context";
import type { TaskStep } from "./step-runner";

const FILE_NAME = "delivery-checkpoint.json";

export interface DeliveryCheckpoint {
  autoReviewOutcome: AutoReviewOutcome | null;
  /** Remaining work per verify step. */
  remainingWork: [string, RemainingWorkItem[]][];
  /** Set when verify compared the result with the approved plan. */
  undeclaredDeviations?: string[];
  /** Tree hash of the commit that comparison looked at. */
  planCheckTree?: string;
}

interface CheckpointState {
  autoReviewOutcome: AutoReviewOutcome | null;
  briefing: DeliveryBriefing;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRemainingEntry(value: unknown): value is [string, RemainingWorkItem[]] {
  return (
    Array.isArray(value) &&
    typeof value[0] === "string" &&
    Array.isArray(value[1]) &&
    value[1].every((item: unknown) => isRecord(item) && typeof item.requirement === "string")
  );
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseCheckpoint(raw: unknown): DeliveryCheckpoint | undefined {
  if (!isRecord(raw)) return undefined;
  const { autoReviewOutcome: outcome, remainingWork, undeclaredDeviations, planCheckTree } = raw;
  if (!Array.isArray(remainingWork) || !remainingWork.every(isRemainingEntry)) return undefined;
  const planCheck = isStringList(undeclaredDeviations)
    ? {
        undeclaredDeviations,
        ...(typeof planCheckTree === "string" ? { planCheckTree } : {}),
      }
    : {};
  if (outcome === null) return { autoReviewOutcome: null, remainingWork, ...planCheck };
  if (!isRecord(outcome) || typeof outcome.unresolvedFindings !== "number") return undefined;
  return {
    autoReviewOutcome: {
      unresolvedFindings: outcome.unresolvedFindings,
      ...(typeof outcome.openFindings === "string" ? { openFindings: outcome.openFindings } : {}),
    },
    remainingWork,
    ...planCheck,
  };
}

/**
 * The checkpoint in `taskDir`, when it was written by the run that started at
 * `notBefore` (epoch ms) or a later one.
 */
export function readDeliveryCheckpoint(
  taskDir: string,
  notBefore: number,
): DeliveryCheckpoint | undefined {
  const path = join(taskDir, FILE_NAME);
  try {
    if (statSync(path).mtimeMs < notBefore) return undefined;
    return parseCheckpoint(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

function writeDeliveryCheckpoint(taskDir: string, state: CheckpointState): void {
  const checkpoint = {
    autoReviewOutcome: state.autoReviewOutcome,
    remainingWork: state.briefing.remainingWorkByStep(),
    undeclaredDeviations: state.briefing.planCheck.undeclared(),
    planCheckTree: state.briefing.planCheck.tree(),
  };
  try {
    writeFileSync(join(taskDir, FILE_NAME), JSON.stringify(checkpoint), "utf8");
  } catch (error) {
    // A resume without a checkpoint runs verify and auto-review again.
    console.warn(`⚠️  Failed to save delivery progress: ${(error as Error).message}`);
  }
}

/** Put a checkpoint's results back into a fresh delivery state. */
export function restoreDeliveryCheckpoint(
  state: CheckpointState,
  checkpoint: DeliveryCheckpoint | undefined,
): void {
  if (!checkpoint) return;
  state.autoReviewOutcome = checkpoint.autoReviewOutcome;
  for (const [step, items] of checkpoint.remainingWork)
    state.briefing.setRemainingWork(step, items);
  if (checkpoint.undeclaredDeviations) {
    state.briefing.planCheck.set(checkpoint.undeclaredDeviations, checkpoint.planCheckTree);
  }
  if (runContext.activeTaskContext && state.briefing.remainingWork().length > 0) {
    runContext.activeTaskContext.hasRemainingWork = true;
  }
}

/**
 * Save the state now and after every step, also one that fails.
 *
 * @param taskDir - Task output directory; nothing is saved without one
 */
export function withDeliveryCheckpoint<Context>(
  steps: readonly TaskStep<Context>[],
  taskDir: string | undefined,
  state: CheckpointState,
): readonly TaskStep<Context>[] {
  if (!taskDir) return steps;
  writeDeliveryCheckpoint(taskDir, state);
  return steps.map((step): TaskStep<Context> => {
    return {
      name: step.name,
      run: async (context) => {
        try {
          return await step.run(context);
        } finally {
          // Also after a failure: the step may have changed code that a
          // completed verification had cleared.
          writeDeliveryCheckpoint(taskDir, state);
        }
      },
    };
  });
}
