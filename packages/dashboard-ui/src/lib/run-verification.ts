/**
 * Did verification approve the code that actually shipped?
 *
 * `verify` records the commit it reviewed, and `delivery` records the commit
 * the run pushed. A run can move between the two: the self-review loop commits
 * fixes, and publish pushes the new head. The run page then shows a green
 * Verification stage for a commit that is no longer what landed, which reads
 * as "the final code passed verification" when it did not. This module turns
 * the recorded SHAs into one quiet note.
 *
 * Old runs (and stage records from before SHA capture) have no delivery stage,
 * so they produce no note and render as before.
 */

import type { RunStageRecord } from "@/lib/api";
import { shortSha } from "@/lib/sha";
import { stageCommitSha } from "@/lib/stage-detail";

export interface VerificationDrift {
  /** Commit the last verification approved. */
  verifiedSha: string;
  /** Commit the run delivered. */
  headSha: string;
  /** Commits between the two, when the worker recorded the count. */
  commitsAfter?: number;
  /** The verified commit is no longer an ancestor of the head (a rebase). */
  historyRewritten?: boolean;
  /** Self-review round that examined `headSha`, when one did. */
  reviewedRound?: number;
}

function parseDetail(detail: string | undefined): Record<string, unknown> | undefined {
  if (!detail) return undefined;
  try {
    const parsed: unknown = JSON.parse(detail);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The commit the run's latest verify stage approved, when it recorded one. */
export function verifiedCommitSha(stages: RunStageRecord[]): string | undefined {
  const verify = [...stages].reverse().find((stage) => stage.stage === "verify");
  if (!verify) return undefined;
  const detail = parseDetail(verify.detail);
  if (!detail || detail.approved !== true) return undefined;
  return stageCommitSha("verify", verify.detail);
}

/** The delivered head and commit count recorded by the run's delivery stage. */
function delivery(stages: RunStageRecord[]): {
  headSha?: string;
  commitsAfter?: number;
  historyRewritten?: boolean;
} {
  const stage = [...stages].reverse().find((entry) => entry.stage === "delivery");
  if (!stage) return {};
  const detail = parseDetail(stage.detail);
  const headSha = stageCommitSha("delivery", stage.detail);
  const commitsAfter =
    detail && typeof detail.commitsAfterVerify === "number" ? detail.commitsAfterVerify : undefined;
  const historyRewritten = detail?.historyRewritten === true ? true : undefined;
  return { headSha, commitsAfter, historyRewritten };
}

/** Self-review rounds that recorded the commit they examined, oldest first. */
function reviewRounds(stages: RunStageRecord[]): Array<{ iteration: number; commitSha: string }> {
  const rounds: Array<{ iteration: number; commitSha: string }> = [];
  for (const stage of stages) {
    if (stage.stage !== "auto_review") continue;
    const detail = parseDetail(stage.detail);
    if (!detail || !Array.isArray(detail.rounds)) continue;
    for (const round of detail.rounds) {
      if (!isObject(round)) continue;
      const iteration = round.iteration;
      const commitSha = round.commitSha;
      if (typeof iteration === "number" && typeof commitSha === "string" && commitSha.trim()) {
        rounds.push({ iteration, commitSha: commitSha.trim() });
      }
    }
  }
  return rounds;
}

/** Last self-review round that examined the delivered head, if any did. */
function reviewedRound(stages: RunStageRecord[], headSha: string): number | undefined {
  let found: number | undefined;
  for (const round of reviewRounds(stages)) {
    if (round.commitSha === headSha) found = round.iteration;
  }
  return found;
}

/**
 * Describe the gap between the commit verification approved and the delivered
 * head. Returns `undefined` when there is no gap or either SHA is unknown.
 *
 * @param stages - The run's stage records in insertion order
 */
export function verificationDrift(stages: RunStageRecord[]): VerificationDrift | undefined {
  const verifiedSha = verifiedCommitSha(stages);
  const { headSha, commitsAfter, historyRewritten } = delivery(stages);
  if (!verifiedSha || !headSha || verifiedSha === headSha) {
    return undefined;
  }
  const round = reviewedRound(stages, headSha);
  return {
    verifiedSha,
    headSha,
    ...(commitsAfter === undefined ? {} : { commitsAfter }),
    ...(historyRewritten === undefined ? {} : { historyRewritten }),
    ...(round === undefined ? {} : { reviewedRound: round }),
  };
}

/**
 * One quiet sentence for the run page, e.g.
 * `Verified at 393ffda6; 2 commits added after verification (reviewed by self-review round 3)`.
 */
export function verificationDriftNote(drift: VerificationDrift): string {
  const added =
    drift.historyRewritten === true
      ? "head history changed after verification"
      : drift.commitsAfter === undefined
        ? "commits were added after verification"
        : `${drift.commitsAfter} ${drift.commitsAfter === 1 ? "commit" : "commits"} added after verification`;
  const reviewed =
    drift.reviewedRound === undefined
      ? ""
      : ` (reviewed by self-review round ${drift.reviewedRound})`;
  return `Verified at ${shortSha(drift.verifiedSha)}; ${added}${reviewed}`;
}
