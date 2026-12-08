import { findRemotePushRejection, isTransientPushRejection } from "./git-push-rejection";
import { Utils } from "./registry";
import type { GitCommandResult } from "./types";

const TRANSIENT_RETRY_DELAY_MS = 5_000;

/**
 * Run a `git push`, repeating it once after a pause when the remote refused
 * `branch` with a transient rejection.
 *
 * @param args - Complete `git push` arguments, reused unchanged for the retry
 * @param branch - Branch being pushed
 * @param options - Verbose logging, working directory, and retry delay
 * @returns The result of the last attempt
 */
export async function pushWithTransientRetry(
  args: string[],
  branch: string,
  options: { verbose?: boolean; cwd?: string; transientRetryDelayMs?: number },
): Promise<GitCommandResult> {
  const { verbose, cwd, transientRetryDelayMs = TRANSIENT_RETRY_DELAY_MS } = options;
  const first = await Utils.executeGitCommand(args, { verbose, cwd });
  if (first.success) return first;

  const output = [first.error, first.output].filter(Boolean).join("\n");
  const rejection = findRemotePushRejection(output, branch);
  if (!rejection || !isTransientPushRejection(rejection)) return first;

  console.warn(`⚠️  The remote rejected '${branch}' with no reason given; retrying the push once`);
  await Bun.sleep(transientRetryDelayMs);
  return Utils.executeGitCommand(args, { verbose, cwd });
}
