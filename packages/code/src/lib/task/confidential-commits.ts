import { neutralizeCommitMessages } from "../utils/confidential-commits";
import type { NeutralizeCommitsResult } from "../utils/confidential-commits";
import { implementationCommitMessage } from "./confidential";

/**
 * Neutralize the unpublished commit messages of a confidential task's branch.
 * Preservation (`wip(<key>)`) commits already name only the key.
 */
export async function neutralizeTaskCommits(input: {
  taskKey: string;
  baseBranch?: string;
  cwd?: string;
}): Promise<NeutralizeCommitsResult> {
  const result = await neutralizeCommitMessages({
    message: implementationCommitMessage(input.taskKey, "", true),
    keepPrefix: `wip(${input.taskKey}):`,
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
