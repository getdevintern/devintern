/**
 * Retry a git operation through hook failures: run it, hand a hook rejection to
 * a fixer, and run it again until it passes or the retry budget is spent.
 */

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
  /** Repair what the hook rejected, given its output. False means give up. */
  fix: (hookError: string) => Promise<boolean>;
  /** True when the fix run already did the operation, so it must not run again. */
  completedByFix?: () => Promise<boolean>;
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
 * failure, or no retries left); `gave_up` means the fixer could not repair it,
 * or `retries` allowed no attempt at all.
 */
type GitHookVerdict<R> =
  | { kind: "passed"; result: R; attempts: number }
  | { kind: "completed_by_fix" }
  | { kind: "failed"; result: R }
  | { kind: "gave_up" };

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
  let attempt = 0;

  while (attempt <= retries) {
    attempt++;
    const result = await operation.run();
    if (result.success) return { kind: "passed", result, attempts: attempt };

    if (!result.hookError || attempt > retries) {
      if (attempt > retries) {
        console.log(`\n❌ Max retries (${retries}) exceeded for ${lines.budget}`);
      }
      return { kind: "failed", result };
    }

    console.log(`\n⚠️  ${lines.hookFailed} (attempt ${attempt}/${retries + 1})`);
    if (!(await operation.fix(result.hookError))) {
      console.log(`\n❌ ${lines.unfixable}`);
      break;
    }
    if (await operation.completedByFix?.()) {
      console.log(`✅ ${lines.alreadyCompleted}`);
      return { kind: "completed_by_fix" };
    }
    console.log(`\n🔄 ${lines.retrying}`);
  }

  return { kind: "gave_up" };
}
