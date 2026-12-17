import { rewordCommitMessages } from "../utils/confidential-commits";
import type { RewordCommitsResult } from "../utils/confidential-commits";
import { implementationCommitMessage } from "./confidential";

/**
 * Neutralize the unpublished commit messages of a confidential task's branch.
 * Preservation (`wip(<key>)`) commits already name only the key.
 */
export async function neutralizeTaskCommits(input: {
  taskKey: string;
  baseBranch?: string;
  cwd?: string;
}): Promise<RewordCommitsResult> {
  const result = await rewordCommitMessages({
    message: implementationCommitMessage(input.taskKey, "", true),
    shouldReword: (message) => !message.startsWith(`wip(${input.taskKey}):`),
    baseBranch: input.baseBranch,
    cwd: input.cwd,
  });
  if (!result.success) {
    console.error(
      `❌ Could not rewrite commit messages of this confidential task: ${result.error}`,
    );
  } else if (result.rewritten > 0) {
    console.log(`🔒 Confidential task: rewrote ${result.rewritten} commit message(s)`);
  }
  return result;
}
