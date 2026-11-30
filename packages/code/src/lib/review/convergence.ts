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
  // Generic review vocabulary: "Missing test for the timeout branch" and
  // "Missing test for the retry branch" share these words but ask for
  // different things, so they must not count toward a match.
  "branch",
  "branches",
  "case",
  "cases",
  "check",
  "checks",
  "code",
  "coverage",
  "error",
  "errors",
  "function",
  "handle",
  "handled",
  "handling",
  "issue",
  "line",
  "lines",
  "missing",
  "path",
  "test",
  "tests",
  "tested",
  "testing",
]);

/** Share of significant issue words two findings must have in common to count as the same. */
const WORD_OVERLAP_THRESHOLD = 0.5;

/**
 * Fewest significant issue words two findings must share to match on wording
 * alone. Short findings reduce to one or two words, and one coinciding word
 * clears the overlap ratio without saying the findings ask for the same thing.
 */
const MIN_SHARED_WORDS = 2;

/**
 * Lower word-overlap bar for findings that also share exactly one code
 * identifier. One shared name alone is weak evidence: in a focused loop most
 * findings in a file mention the same function under review.
 */
const SHARED_IDENTIFIER_WORD_OVERLAP = 0.25;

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

function wordOverlap(a: Set<string>, b: Set<string>): { shared: number; ratio: number } {
  if (a.size === 0 || b.size === 0) return { shared: 0, ratio: 0 };
  let shared = 0;
  for (const word of a) if (b.has(word)) shared++;
  return { shared, ratio: shared / (a.size + b.size - shared) };
}

/**
 * Whether two findings are the same issue raised again: same file, and either
 * two or more shared code identifiers (other than the file's own name), one
 * shared identifier plus some shared issue wording, or mostly the same issue
 * wording (at least two shared words once generic review vocabulary such as
 * "missing", "test", or "branch" is dropped). A single shared identifier is not enough, since two different bugs
 * in the same function both name it. Line numbers and priority are ignored,
 * since fixes shift lines and reviewers re-rate. Findings without a file never
 * match.
 *
 * @param a - A finding
 * @param b - Another finding
 * @returns `true` when they describe the same issue
 */
export function isSameFinding(a: ReviewFeedbackItem, b: ReviewFeedbackItem): boolean {
  const fileA = normalizeFile(a.file);
  if (!fileA || fileA !== normalizeFile(b.file)) return false;
  const idsB = issueIdentifiers(b, fileA);
  let sharedIds = 0;
  for (const id of issueIdentifiers(a, fileA)) {
    if (idsB.has(id)) sharedIds++;
  }
  if (sharedIds >= 2) return true;
  const overlap = wordOverlap(significantWords(a.issue), significantWords(b.issue));
  return (
    (overlap.shared >= MIN_SHARED_WORDS && overlap.ratio >= WORD_OVERLAP_THRESHOLD) ||
    (sharedIds === 1 && overlap.ratio >= SHARED_IDENTIFIER_WORD_OVERLAP)
  );
}

/**
 * Decide whether the loop has stopped converging.
 *
 * - `flat_blocking_count`: the blocking count did not drop for two consecutive
 *   reviews (needs at least three reviews) and at least one of this review's
 *   blocking findings repeats one the fixer was already asked to address. A
 *   flat count of brand-new findings means the fixer resolved what it was
 *   given, so the loop keeps going until the cap.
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
  const repeated = current.filter((item) =>
    addressedEarlier.some((earlier) => isSameFinding(item, earlier)),
  ).length;
  const n = blockingCounts.length;
  if (
    n >= 3 &&
    repeated > 0 &&
    blockingCounts[n - 1] >= blockingCounts[n - 2] &&
    blockingCounts[n - 2] >= blockingCounts[n - 3]
  ) {
    return "flat_blocking_count";
  }
  if (current.length > 0 && repeated * 2 > current.length) return "repeated_findings";
  return null;
}
