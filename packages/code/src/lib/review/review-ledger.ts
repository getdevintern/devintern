/**
 * Ledger of earlier auto-review rounds, shown to the reviewer and the fixer.
 *
 * Reviewer and fixer are fresh agent processes each round, so without a
 * ledger the reviewer re-raises findings the fixer already handled (or that
 * it rated low earlier) and the fixer can undo an earlier round's fix.
 */

import { untrustedContentBlock } from "../prompts/untrusted-content";
import type { ReviewFeedbackItem, ReviewPriority } from "../../types/auto-review";

/** One earlier review round: its findings and the ones handed to the fixer. */
export interface ReviewRound {
  iteration: number;
  feedback: { items: ReviewFeedbackItem[] };
  addressed: ReviewFeedbackItem[];
}

/** Longest title kept per finding. */
const MAX_TITLE_CHARS = 140;

/** Character budget for all ledger entries together. */
export const MAX_LEDGER_CHARS = 4000;

const PRIORITY_ORDER: Record<ReviewPriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

/** First sentence or line of the issue text, collapsed and truncated. */
function findingTitle(issue: string): string {
  const collapsed = issue.replace(/\s+/g, " ").trim();
  const sentence = collapsed.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? collapsed;
  return sentence.length > MAX_TITLE_CHARS
    ? `${sentence.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`
    : sentence;
}

/** Whether an earlier round handed this finding to the fixer. */
function wasAddressed(round: ReviewRound, item: ReviewFeedbackItem): boolean {
  // `addressed` holds the same objects as `feedback.items`; compare by value
  // too so rounds rebuilt from JSON still match.
  return round.addressed.some(
    (a) =>
      a === item ||
      (a.file === item.file && a.priority === item.priority && a.issue === item.issue),
  );
}

/**
 * Compact ledger of earlier rounds: one line per finding with its file,
 * title, priority, and outcome. Within each round, findings handed to the
 * fixer come first, then by priority, so a full budget drops low/info notes
 * before fixes. Bounded by {@link MAX_LEDGER_CHARS}; the rest is counted in a
 * trailing "omitted" line.
 *
 * @param rounds - Earlier rounds, oldest first
 * @returns Ledger text, or `""` when there are no earlier findings
 */
export function buildReviewLedger(rounds: ReviewRound[]): string {
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const round of rounds) {
    const entries = round.feedback.items
      .map((item) => ({ item, addressed: wasAddressed(round, item) }))
      .sort(
        (a, b) =>
          Number(b.addressed) - Number(a.addressed) ||
          PRIORITY_ORDER[a.item.priority] - PRIORITY_ORDER[b.item.priority],
      );
    for (const { item, addressed } of entries) {
      const outcome = addressed
        ? `addressed by the fixer in round ${round.iteration}`
        : "not addressed";
      const line = `- Round ${round.iteration} [${item.priority}] \`${item.file?.trim() || "(no file)"}\`: ${findingTitle(item.issue)} (${outcome})`;
      if (used + line.length + 1 > MAX_LEDGER_CHARS) {
        omitted++;
        continue;
      }
      lines.push(line);
      used += line.length + 1;
    }
  }
  if (omitted > 0) lines.push(`- … ${omitted} more earlier finding(s) omitted`);
  return lines.join("\n");
}

/**
 * Review-prompt section for the ledger, with the rules for using it.
 *
 * @param rounds - Earlier rounds, oldest first
 * @returns Markdown section, or `""` on the first review
 */
export function reviewerLedgerSection(rounds: ReviewRound[]): string {
  const ledger = buildReviewLedger(rounds);
  if (!ledger) return "";
  return [
    "## Earlier Review Rounds",
    "Findings from earlier reviews of this PR and what happened to each:",
    "",
    // Ledger text derives from earlier agent output on the PR diff.
    untrustedContentBlock(ledger, "earlier auto-review findings"),
    "",
    "Use this ledger as follows:",
    "- Do not re-raise a finding marked addressed unless the current diff still shows the problem; if it does, say what in the diff still shows it.",
    "- Do not raise the priority of a finding previously rated `low` or `info` unless the latest diff made it worse; if it did, say how.",
    "- Keep the priority of a finding you raise again the same as before unless the diff changed its impact.",
  ].join("\n");
}

/**
 * Fix-prompt section for the ledger, so the fixer does not undo earlier fixes.
 *
 * @param rounds - Earlier rounds, oldest first
 * @returns Markdown section, or `""` on the first fix
 */
export function fixerLedgerSection(rounds: ReviewRound[]): string {
  const ledger = buildReviewLedger(rounds);
  if (!ledger) return "";
  return [
    "## Earlier Review Rounds",
    "Findings from earlier review rounds of this PR. Fixes for the ones marked addressed are already in the branch:",
    "",
    untrustedContentBlock(ledger, "earlier auto-review findings"),
    "",
    "Do not undo or weaken an earlier round's fix while addressing the current feedback. If a current item conflicts with an earlier fix, keep the earlier fix and say so in your summary.",
  ].join("\n");
}
