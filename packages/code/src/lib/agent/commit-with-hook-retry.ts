import { runContext } from "../cli/context";
import { isConfidentialTask } from "../task/confidential";
import { Utils } from "../utils";
import { isCommitAlreadyComplete, runAgentHarnessToFixGitHook } from "./git-hook-fixer";
import { logHookErrorToFile } from "./plan";
import type { FinalizeContext } from "./run-harness-git";

/** Commit once, allowing the agent to repair pre-commit hook failures. */
export async function commitWithHookRetry(
  ctx: FinalizeContext,
  taskKey: string,
  taskSummary: string,
) {
  let attempt = 0;
  while (attempt <= ctx.hookRetries) {
    attempt++;
    const result = await Utils.commitChanges(taskKey, taskSummary, {
      verbose: runContext.options.verbose,
      author: ctx.gitAuthor,
      confidential: isConfidentialTask(ctx.task),
    });
    if (result.success) {
      console.log(`✅ ${result.message}`);
      return { success: true, result };
    }
    if (result.configError) {
      // Host configuration, not a hook: an agent cannot fix it, so fail fast.
      console.log(`\n❌ ${result.message}`);
      return { success: false, result };
    }
    if (result.hookError && attempt <= ctx.hookRetries) {
      console.log(`\n⚠️  Git hook failed (attempt ${attempt}/${ctx.hookRetries + 1})`);
      const fixed = await runAgentHarnessToFixGitHook(
        "commit",
        ctx.harness,
        ctx.executablePath,
        ctx.maxTurns,
        { hookError: result.hookError },
      );
      logHookErrorToFile(taskKey, "commit", attempt, result.hookError, fixed !== false);
      if (fixed) {
        if (await isCommitAlreadyComplete()) {
          console.log("✅ Commit already completed during hook fix");
          return {
            success: true,
            result: { message: `Successfully committed changes for ${taskKey} (via hook fix)` },
          };
        }
        console.log("\n🔄 Retrying commit after Agent fixed the issues...");
        continue;
      }
      console.log("\n❌ Could not fix git hook errors automatically");
      return { success: false, result };
    }
    if (attempt > ctx.hookRetries) {
      console.log(`\n❌ Max retries (${ctx.hookRetries}) exceeded for git hook fixes`);
    }
    console.log(`⚠️  ${result.message}`);
    return { success: false, result };
  }
  return { success: false, result: { message: "Max retries exceeded" } };
}
