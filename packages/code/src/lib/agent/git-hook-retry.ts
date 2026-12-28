/**
 * Retry a git operation through hook failures: run it, hand a hook rejection to
 * a fixer, and run it again until it passes or the retry budget is spent.
 */

import type { HookFailure, HookFixOutcome } from "./git-hook-fixer";
import { NOTHING_CHANGED } from "./repair-fingerprint";

interface GitHookResult {
  success: boolean;
  /** Present when a git hook rejected the operation, which a fixer can act on. */
  hookError?: string;
  message: string;
}

interface GitHookOperation<R extends GitHookResult> {
  /** Fix runs allowed. The operation itself runs at most `retries + 1` times. */
  retries: number;
  run: () => Promise<R>;
  /**
   * Repair what the hook rejected; `turn` counts fix runs from 1. A fix that
   * ends `stillFailing` is followed by another one for the newer failure,
   * without running the operation in between: the hook has just rejected it,
   * and the repair may not even be committed yet.
   */
  fix: (failure: HookFailure, turn: number) => Promise<HookFixOutcome>;
  /** True when the fix run already did the operation, so it must not run again. */
  completedByFix?: (outcome: HookFixOutcome) => Promise<boolean>;
  /** Console wording of this operation. */
  lines: {
    /** `⚠️  <hookFailed> (attempt n/m)` */
    hookFailed: string;
    retrying: string;
    alreadyCompleted?: string;
    unfixable: string;
    /** `Max retries (n) exceeded for <budget>` */
    budget: string;
  };
}

/**
 * How the operation ended. `failed` carries the last result (not a hook
 * failure, or no retries left); `gave_up` means the fixer could not repair it
 * (`result` is the failure it was given), or `retries` allowed no attempt at all.
 */
type GitHookVerdict<R> =
  | { kind: "passed"; result: R; attempts: number }
  | { kind: "completed_by_fix" }
  | { kind: "failed"; result: R }
  | { kind: "gave_up"; result?: R };

/**
 * Run `operation`, repairing hook failures. Errors thrown by any callback (such
 * as a usage limit from the fixer's agent) propagate.
 *
 * @param operation - The git step, its fixer, the retry budget and its wording
 * @returns How it ended. The caller reports success and final failure itself
 */
export async function retryThroughGitHook<R extends GitHookResult>(
  operation: GitHookOperation<R>,
): Promise<GitHookVerdict<R>> {
  const { retries, lines } = operation;
  const outOfBudget = () =>
    console.log(`\n❌ Max retries (${retries}) exceeded for ${lines.budget}`);
  let turns = 0;
  let outcome: HookFixOutcome | undefined;

  while (turns <= retries) {
    const result = await operation.run();
    if (result.success) return { kind: "passed", result, attempts: turns + 1 };

    if (!result.hookError || turns >= retries) {
      if (turns >= retries) outOfBudget();
      return { kind: "failed", result };
    }
    if (outcome === "unchanged") {
      console.log(`\n❌ ${NOTHING_CHANGED}`);
      console.log(`❌ ${lines.unfixable}`);
      return { kind: "gave_up", result };
    }

    let failure: HookFailure | undefined = { hookError: result.hookError };
    while (failure) {
      if (turns >= retries) {
        outOfBudget();
        const hook = failure.repairRejectedBy ?? "pre-push";
        const message = `the ${hook} hook still rejects the last repair`;
        return { kind: "failed", result: { ...result, hookError: failure.hookError, message } };
      }
      turns++;
      const what = failure.repairRejectedBy
        ? `The ${failure.repairRejectedBy} hook rejected the repair`
        : lines.hookFailed;
      console.log(`\n⚠️  ${what} (attempt ${turns}/${retries + 1})`);
      outcome = await operation.fix(failure, turns);
      if (outcome === false) {
        console.log(`\n❌ ${lines.unfixable}`);
        return { kind: "gave_up", result };
      }
      failure = typeof outcome === "object" ? outcome.stillFailing : undefined;
    }

    if (outcome !== undefined && (await operation.completedByFix?.(outcome))) {
      console.log(`✅ ${lines.alreadyCompleted}`);
      return { kind: "completed_by_fix" };
    }
    console.log(`\n🔄 ${lines.retrying}`);
  }

  return { kind: "gave_up" };
}
