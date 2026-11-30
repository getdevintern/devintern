/**
 * Self-review (auto_review) rounds for the run timeline.
 *
 * Newer `auto_review` stage records carry each review round in
 * `detail.rounds`: the verdict, counts, findings, and what the fix pass after
 * it reported. Older records only carry per-round SHAs; for those the rounds
 * come from the run's artifacts instead: the loop summary (`auto-review`,
 * which has the full history) or, failing that, the per-review feedback files
 * (`auto-review-feedback-N`).
 *
 * Pure (no React) so it is unit-testable.
 */

import type { TaskArtifactFile } from "@/lib/api";
import { hasRoundDetail, toReviewItems as mapReviewItems } from "@/lib/stage-detail";
import type { ReviewItem } from "@/lib/stage-detail";

export interface SelfReviewRound {
  iteration: number;
  approved?: boolean;
  summary?: string;
  /** Findings at or above the loop's threshold, when known. */
  blocking?: number;
  /** Every finding the review listed. */
  total: number;
  /** Findings to show; may be fewer than `total` when the record was bounded. */
  items: ReviewItem[];
  /** Findings sent to the fix pass after this review. */
  fixed?: number;
  /** What the fix pass after this review reported. */
  fixSummary?: string;
  commitSha?: string;
  /** The last review: nothing fixed its findings, so they were left open. */
  final: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseJson(text: string | undefined | null): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function toReviewItems(items: unknown): ReviewItem[] {
  return Array.isArray(items) ? mapReviewItems(items) : [];
}

/** Mark the last round final; sort by iteration. */
function finish(rounds: Omit<SelfReviewRound, "final">[]): SelfReviewRound[] {
  const sorted = [...rounds].sort((a, b) => a.iteration - b.iteration);
  return sorted.map((round, index) => ({ ...round, final: index === sorted.length - 1 }));
}

/**
 * Rounds recorded on the stage detail itself, or `undefined` for records that
 * predate per-round detail (their rounds carry only a SHA).
 *
 * @param detail - Raw `auto_review` stage detail
 */
export function roundsFromStageDetail(detail: string | undefined): SelfReviewRound[] | undefined {
  const parsed = parseJson(detail);
  if (!isObject(parsed) || !Array.isArray(parsed.rounds)) return undefined;
  const raw = parsed.rounds.filter(isObject);
  if (!hasRoundDetail(parsed)) return undefined;
  const finalItems = isObject(parsed.finalFeedback)
    ? toReviewItems(parsed.finalFeedback.items)
    : [];
  const rounds = finish(
    raw.map((round) => ({
      iteration: typeof round.iteration === "number" ? round.iteration : 0,
      approved: typeof round.approved === "boolean" ? round.approved : undefined,
      summary: optionalString(round.summary),
      blocking: typeof round.blocking === "number" ? round.blocking : undefined,
      total: typeof round.total === "number" ? round.total : 0,
      items: toReviewItems(round.items),
      fixed: typeof round.fixed === "number" ? round.fixed : undefined,
      fixSummary: optionalString(round.fixSummary),
      commitSha: optionalString(round.commitSha),
    })),
  );
  // A bounded record drops round findings to fit; the final review's findings
  // are still on `finalFeedback`.
  const last = rounds.at(-1);
  if (last && last.items.length === 0 && last.total > 0) last.items = finalItems;
  return rounds;
}

/**
 * Rounds from the loop summary artifact (`auto-review-summary.json`, an
 * `AutoReviewLoopResult`), or `undefined` when it does not parse.
 *
 * @param content - Artifact text
 */
export function roundsFromSummaryArtifact(content: string | null): SelfReviewRound[] | undefined {
  const parsed = parseJson(content);
  if (!isObject(parsed) || !Array.isArray(parsed.history)) return undefined;
  const history = parsed.history.filter(isObject);
  if (history.length === 0) return undefined;
  const unresolved = Array.isArray(parsed.unresolved) ? parsed.unresolved.length : undefined;
  return finish(
    history.map((round, index) => {
      const feedback = isObject(round.feedback) ? round.feedback : {};
      const items = toReviewItems(feedback.items);
      const addressed = Array.isArray(round.addressed) ? round.addressed.length : 0;
      const last = index === history.length - 1;
      return {
        iteration: typeof round.iteration === "number" ? round.iteration : index + 1,
        approved: typeof feedback.approved === "boolean" ? feedback.approved : undefined,
        summary: optionalString(feedback.summary),
        blocking: last ? unresolved : addressed,
        total: items.length,
        items,
        fixed: addressed > 0 ? addressed : undefined,
        fixSummary: optionalString(round.fixSummary) ?? optionalString(round.fixOutputTail),
        commitSha: optionalString(round.commitSha),
      };
    }),
  );
}

/**
 * Rounds from per-review feedback artifacts (`ReviewFeedback` JSON each). They
 * carry no fix report or blocking threshold.
 *
 * @param files - Review iteration and artifact text, in any order
 */
export function roundsFromFeedbackArtifacts(
  files: Array<{ iteration: number; content: string | null }>,
): SelfReviewRound[] | undefined {
  const rounds = files.flatMap(({ iteration, content }) => {
    const parsed = parseJson(content);
    if (!isObject(parsed)) return [];
    const items = toReviewItems(parsed.items);
    return [
      {
        iteration,
        approved: typeof parsed.approved === "boolean" ? parsed.approved : undefined,
        summary: optionalString(parsed.summary),
        total: items.length,
        items,
      },
    ];
  });
  return rounds.length > 0 ? finish(rounds) : undefined;
}

const FEEDBACK_KEY = /^auto-review-feedback-(\d+)$/;

/** Artifact ids the timeline can rebuild self-review rounds from. */
export interface RoundArtifacts {
  /** The loop summary (`auto-review`), which carries the full history. */
  summaryId?: string;
  /** Per-review feedback files of the latest execution, by review iteration. */
  feedback: Array<{ iteration: number; id: string }>;
}

/**
 * Pick the artifacts that describe the run's latest self-review loop: the
 * latest summary, and the latest execution's per-review feedback as a fallback
 * when the summary cannot be read.
 *
 * @param artifacts - The run's artifact list
 */
export function roundArtifacts(artifacts: TaskArtifactFile[]): RoundArtifacts | undefined {
  const available = artifacts.filter((file) => file.available);
  const summary = available
    .filter((file) => file.key === "auto-review")
    .sort((a, b) => a.createdAt - b.createdAt)
    .at(-1);
  const feedback = available.flatMap((file) => {
    const match = FEEDBACK_KEY.exec(file.key);
    return match ? [{ iteration: Number(match[1]), file }] : [];
  });
  // One run can execute the loop more than once; keep the latest execution's.
  const execution = Math.max(...feedback.map((entry) => entry.file.iteration));
  const latest = new Map<number, TaskArtifactFile>();
  for (const entry of feedback) {
    if (entry.file.iteration !== execution) continue;
    const prior = latest.get(entry.iteration);
    if (!prior || prior.createdAt <= entry.file.createdAt) latest.set(entry.iteration, entry.file);
  }
  if (!summary && latest.size === 0) return undefined;
  return {
    ...(summary ? { summaryId: summary.id } : {}),
    feedback: [...latest]
      .sort(([a], [b]) => a - b)
      .map(([iteration, file]) => ({ iteration, id: file.id })),
  };
}
