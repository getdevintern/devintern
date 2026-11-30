/**
 * Record the commit a delivery pushed.
 *
 * The dashboard compares this with the commit `verify` approved so a green
 * verification cannot hide that review fixes changed the shipped code. Recorded
 * as a `delivery` stage rather than on the run row: stage details are already
 * the place a pipeline step explains what it did.
 */

import { latestRunStage, recordRunStage } from "../state/run-recorder";
import { Utils } from "../utils";
import { readHeadSha } from "../utils/git-head";

/** The commit the current run's latest successful verification approved. */
function verifiedCommitSha(): string | undefined {
  const detail = latestRunStage("verify")?.detail;
  if (!detail) return undefined;
  try {
    const parsed = JSON.parse(detail) as { approved?: unknown; commitSha?: unknown };
    return parsed.approved === true && typeof parsed.commitSha === "string"
      ? parsed.commitSha
      : undefined;
  } catch {
    return undefined;
  }
}

/** Commits between `verifiedSha` and `headSha`, or undefined when git cannot say. */
async function commitsAfter(
  verifiedSha: string,
  headSha: string,
  cwd: string,
): Promise<number | undefined> {
  const result = await Utils.executeGitCommand(
    ["rev-list", "--count", `${verifiedSha}..${headSha}`],
    { cwd },
  );
  const value = Number(result.output.trim());
  return result.success && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Record a `delivery` stage with the pushed HEAD and, when verification
 * approved an older commit, how far the head moved past it. Best-effort: a
 * failure never blocks the push that already succeeded.
 *
 * @param cwd - Repository working directory (defaults to the process cwd)
 */
export async function recordDeliveredHead(cwd: string = process.cwd()): Promise<void> {
  const headSha = readHeadSha(cwd);
  if (!headSha) return;
  const verifiedSha = verifiedCommitSha();
  const added =
    verifiedSha && verifiedSha !== headSha
      ? await commitsAfter(verifiedSha, headSha, cwd)
      : undefined;
  const short = headSha.slice(0, 8);
  recordRunStage("delivery", {
    status: "succeeded",
    summary:
      added === undefined
        ? `Pushed ${short}`
        : `Pushed ${short} (${added} commit(s) after verification)`,
    detail: {
      commitSha: headSha,
      ...(added === undefined ? {} : { commitsAfterVerify: added }),
    },
  });
}
