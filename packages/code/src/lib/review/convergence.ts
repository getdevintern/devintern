/**
 * Non-convergence checks for the auto-review loop.
 *
 * A loop whose reviewer keeps finding about as many blocking issues, or keeps
 * re-raising issues the fixer already worked on, rarely ends in approval; it
 * just spends the remaining reviews. These checks let the loop stop early and
 * hand the open findings to a human instead.
 */

import type { NonConvergenceSignal, ReviewFeedbackItem } from "../../types/auto-review";

/** Words too common in review prose to say two findings are about the same thing. */
const STOPWORDS = new Set([
  "about",
  "after",
  "also",
  "because",
  "before",
  "being",
  "does",
  "from",
  "have",
  "into",
  "never",
  "only",
  "should",
  "still",
  "that",
  "their",
  "there",
  "these",
  "this",
  "when",
  "where",
  "which",
  "while",
  "with",
  "without",
  "would",
]);

/** Share of significant issue words two findings must have in common to count as the same. */
const WORD_OVERLAP_THRESHOLD = 0.5;

function normalizeFile(file: string | undefined): string | undefined {
  const trimmed = file?.trim().replace(/^\.\//, "");
  return trimmed ? trimmed : undefined;
}

/**
 * Code-like names in a finding's issue text: backticked spans plus dotted,
 * camelCase, PascalCase, snake_case, and `--flag` tokens. Lowercased.
 *
 * @param text - Finding issue text
 * @returns Set of identifiers
 */
export function extractIdentifiers(text: string): Set<string> {
  const identifiers = new Set<string>();
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    identifiers.add(match[1].trim().toLowerCase());
  }
  const patterns = [
    /\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\b/g, // dotted: foo.bar, auto-review.ts
    /\b[a-z][a-z0-9]*[A-Z][\w$]*\b/g, // camelCase
    /\b[A-Z][a-z0-9]+[A-Z][\w$]*\b/g, // PascalCase
    /\b[A-Za-z0-9]+_[\w]+\b/g, // snake_case, SCREAMING_CASE
    /--[a-z][\w-]*/g, // CLI flags
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      identifiers.add(match[0].toLowerCase());
    }
  }
  for (const id of identifiers) {
    // Prose abbreviations such as `e.g` or `i.e` are not code names.
    if (id.includes(".") && id.split(".").some((segment) => segment.length < 2)) {
      identifiers.delete(id);
    }
  }
  return identifiers;
}

/**
 * Whether an identifier only names the finding's own file (its path, its
 * basename, either with a `:line` suffix, or any path-like token). Both
 * findings already share the file, so such a name says nothing about the issue.
 */
function namesFile(id: string, file: string): boolean {
  if (id.includes("/") || id.includes("\\")) return true;
  const bare = id.replace(/:\d+(?:-\d+)?$/, "");
  const path = file.toLowerCase();
  const basename = path.slice(path.lastIndexOf("/") + 1);
  return bare === path || bare === basename;
}

function issueIdentifiers(item: ReviewFeedbackItem, file: string): Set<string> {
  const ids = extractIdentifiers(item.issue);
  for (const id of ids) if (namesFile(id, file)) ids.delete(id);
  return ids;
}

function significantWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z][a-z0-9_]{3,}/g) ?? [];
  return new Set(words.filter((word) => !STOPWORDS.has(word)));
}

function wordOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * Whether two findings are the same issue raised again: same file, and either
 * a shared code identifier (other than the file's own name) or mostly the same
 * issue wording. Line numbers and
 * priority are ignored, since fixes shift lines and reviewers re-rate.
 * Findings without a file never match.
 *
 * @param a - A finding
 * @param b - Another finding
 * @returns `true` when they describe the same issue
 */
export function isSameFinding(a: ReviewFeedbackItem, b: ReviewFeedbackItem): boolean {
  const fileA = normalizeFile(a.file);
  if (!fileA || fileA !== normalizeFile(b.file)) return false;
  const idsB = issueIdentifiers(b, fileA);
  for (const id of issueIdentifiers(a, fileA)) {
    if (idsB.has(id)) return true;
  }
  return (
    wordOverlap(significantWords(a.issue), significantWords(b.issue)) >= WORD_OVERLAP_THRESHOLD
  );
}

/**
 * Decide whether the loop has stopped converging.
 *
 * - `flat_blocking_count`: the blocking count did not drop for two consecutive
 *   reviews (needs at least three reviews).
 * - `repeated_findings`: more than half of this review's blocking findings
 *   repeat a finding the fixer was already asked to address.
 *
 * @param blockingCounts - Blocking finding count per review so far, oldest first, current last
 * @param current - This review's blocking findings
 * @param addressedEarlier - Findings handed to the fixer in earlier iterations
 * @returns The signal that fired, or `null` while the loop is still converging
 */
export function detectNonConvergence(
  blockingCounts: number[],
  current: ReviewFeedbackItem[],
  addressedEarlier: ReviewFeedbackItem[],
): NonConvergenceSignal | null {
  const n = blockingCounts.length;
  if (
    n >= 3 &&
    blockingCounts[n - 1] >= blockingCounts[n - 2] &&
    blockingCounts[n - 2] >= blockingCounts[n - 3]
  ) {
    return "flat_blocking_count";
  }
  if (current.length > 0 && addressedEarlier.length > 0) {
    const repeated = current.filter((item) =>
      addressedEarlier.some((earlier) => isSameFinding(item, earlier)),
    ).length;
    if (repeated * 2 > current.length) return "repeated_findings";
  }
  return null;
}
