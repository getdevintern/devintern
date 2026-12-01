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

/** How `headSha` relates to the commit verification approved. */
type HeadDistance =
  | { kind: "ahead"; commits: number }
  /** `verifiedSha` is no longer an ancestor of HEAD: the branch was rebased. */
  | { kind: "rewritten" };

/**
 * Measure how far `headSha` moved past `verifiedSha`, or undefined when git
 * cannot say.
 *
 * A differing SHA is not always added commits. The stack-base guard can rebase
 * the branch onto a base that merged after verification, which replays the same
 * feature patch as new commits and drops the verified SHA from HEAD's history.
 * Counting `verifiedSha..headSha` then includes the new base's commits and
 * reports them as review fixes. `rev-list --left-right --count` separates the
 * two: a commit reachable from `verifiedSha` but not HEAD means the history was
 * rewritten, so there is no meaningful count to report.
 */
async function headDistance(
  verifiedSha: string,
  headSha: string,
  cwd: string,
): Promise<HeadDistance | undefined> {
  const result = await Utils.executeGitCommand(
    ["rev-list", "--left-right", "--count", `${verifiedSha}...${headSha}`],
    { cwd },
  );
  if (!result.success) return undefined;
  const [left, right] = result.output.trim().split(/\s+/).map(Number);
  if (!Number.isInteger(left) || !Number.isInteger(right) || left < 0 || right < 0) {
    return undefined;
  }
  return left > 0 ? { kind: "rewritten" } : { kind: "ahead", commits: right };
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
  const distance =
    verifiedSha && verifiedSha !== headSha
      ? await headDistance(verifiedSha, headSha, cwd)
      : undefined;
  const short = headSha.slice(0, 8);
  recordRunStage("delivery", {
    status: "succeeded",
    summary:
      distance === undefined
        ? `Pushed ${short}`
        : distance.kind === "rewritten"
          ? `Pushed ${short} (head history changed after verification)`
          : `Pushed ${short} (${distance.commits} commit(s) after verification)`,
    detail: {
      commitSha: headSha,
      ...(distance?.kind === "rewritten"
        ? { historyRewritten: true }
        : distance?.kind === "ahead"
          ? { commitsAfterVerify: distance.commits }
          : {}),
    },
  });
}
