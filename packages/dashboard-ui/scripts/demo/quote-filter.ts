/**
 * Find and remove quotes of excluded runs (task keys, ticket titles, PR URLs)
 * in whatever else is exported.
 */

import { SECURITY_TAG } from "./sensitive-runs";
import type { Sensitivity, Title } from "./sensitive-runs";

const REPLACEMENT = "[excluded]";
const WORD = "\\p{L}\\p{N}";
/** Start of a word, including right after a literal `\n` in JSON-encoded text. */
const START = `(?:(?<![${WORD}])|(?<=\\\\[nrt]))`;
const END = `(?![${WORD}])`;
/** Between a title's words: punctuation, markdown, line wraps, slug dashes. */
const GAP = `(?:\\\\[nrt]|[^${WORD}]){1,12}`;

/** Titles and opening headings that say nothing about the task. */
const GENERIC_TITLES = new Set([
  "acceptance criteria",
  "background",
  "bug report",
  "context",
  "description",
  "details",
  "overview",
  "problem",
  "summary",
  "desired behaviour",
  "desired behavior",
  "expected behaviour",
  "expected behavior",
  "problem statement",
  "steps to reproduce",
  "task description",
]);

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Numbers this long are distinctive enough to match wherever they stand alone. */
const DISTINCT_DIGITS = 4;
/** What has to precede a shorter number for it to read as a task reference. */
const SHORT_NUMBER_CONTEXT = [
  // `#12`, `AB#12`, `GH-12`
  "#",
  `${START}GH-`,
  // Branch names and tracker URLs
  "(?:feature|issues|work_items|_workitems/edit)/",
  // `issue 12`, `task #12`, `work item 12`
  `${START}(?:issue|task|ticket|story|bug|work[ _-]?item)s?[ \\t:#-]{1,3}`,
  // `"taskKey": "12"`, also JSON-encoded, and `ticket_key=12`
  `(?:task|ticket|issue)_?(?:key|id|number)[\\\\"']*[ \\t]*[:=][ \\t\\\\"'#]*`,
].join("|");
/** JSON fields whose whole value is a task key. */
const KEY_FIELD = /^(?:task|ticket|issue)_?(?:key|id|number)$/i;

const issueNumber = (key: string): string | undefined => /^#?(\d+)$/.exec(key)?.[1];

function keyPattern(key: string): string {
  const number = issueNumber(key);
  if (!number) return `${START}${escape(key)}${END}`;
  // The lookahead keeps an issue number such as 2026 from matching every date.
  if (number.length >= DISTINCT_DIGITS) return `${START}${number}${END}(?!-\\d\\d-\\d\\d)`;
  return `(?:${SHORT_NUMBER_CONTEXT})${number}(?!\\d)`;
}

/** A long title is recognized by its first words, since quotes often cut it short. */
const PREFIX_WORDS = 6;
const PREFIX_CHARS = 40;
const MIN_PREFIX_CHARS = 20;
/** Bounds the pattern built for a description whose first line is a whole paragraph. */
const MAX_TAIL_WORDS = 60;

/** How many leading words of a title are enough to recognize it. */
function prefixLength(words: string[]): number {
  let chars = -1;
  for (const [index, word] of words.entries()) {
    chars += word.length + 1;
    if (chars >= PREFIX_CHARS || (index + 1 >= PREFIX_WORDS && chars >= MIN_PREFIX_CHARS)) {
      return index + 1;
    }
  }
  return words.length;
}

/** The required prefix, then as much of the rest as is there, so it is redacted too. */
function wordsPattern(words: string[]): string {
  const length = prefixLength(words);
  const prefix = words.slice(0, length).map(escape).join(GAP);
  const tail = words
    .slice(length, length + MAX_TAIL_WORDS)
    .reduceRight((rest, word) => `(?:${GAP}${escape(word)}${rest})?`, "");
  const long = length < words.length || words.join(" ").length >= PREFIX_CHARS;
  // No end boundary on long titles: stored titles are often truncated.
  return `${START}${prefix}${tail}${long ? "" : END}`;
}

function titlePatterns({ text, explicit }: Title): string[] {
  // Also match the title without its `[Security]` / `[KEY]` tags.
  const untagged = text.replace(/^(?:\s*\[[^\]]*\])+[\s:-]*/, "");
  const securityTagged = SECURITY_TAG.test(text.slice(0, text.length - untagged.length));
  return [...new Set([text, untagged])].flatMap((variant) => {
    const words = variant.match(new RegExp(`[${WORD}]+`, "gu")) ?? [];
    const joined = words.join(" ");
    // Too short or generic to search for: it would blank unrelated text.
    // What follows a `[Security]` tag is often one word ("Auth").
    const strict = !explicit || (securityTagged && variant === untagged);
    const specific = strict ? words.length >= 2 && joined.length >= 10 : joined.length >= 4;
    const usable = specific && !GENERIC_TITLES.has(joined.toLowerCase());
    return usable ? [wordsPattern(words)] : [];
  });
}

export interface QuoteFilter {
  mentions: (value: string) => boolean;
  redact: (value: string) => string;
  /**
   * {@link redact} applied to every string of a parsed JSON or TOML value.
   * Object keys are never renamed; an entry whose key is a quote is removed.
   */
  redactValue: (value: unknown) => unknown;
}

export function createQuoteFilter({
  taskKeys,
  titles,
  prUrls,
}: Pick<Sensitivity, "taskKeys" | "titles" | "prUrls">): QuoteFilter {
  // Longest first, so a title is removed whole before a key inside it.
  const patterns = [
    ...new Set([
      ...titles.flatMap(titlePatterns),
      ...prUrls.map((url) => `${escape(url)}(?![${WORD}])`),
      ...taskKeys.map(keyPattern),
    ]),
  ].sort((a, b) => b.length - a.length);
  const expressions = patterns.map((pattern) => new RegExp(pattern, "giu"));

  const mentions = (value: string): boolean =>
    expressions.some((expression) => value.search(expression) !== -1);
  const redact = (value: string): string =>
    expressions.reduce((result, expression) => result.replace(expression, REPLACEMENT), value);
  const numbers = new Set(taskKeys.flatMap((key) => issueNumber(key) ?? []));
  const isExcludedNumber = (value: unknown): boolean =>
    (typeof value === "string" || typeof value === "number") &&
    numbers.has(String(value).replace(/^#/, ""));
  const redactValue = (value: unknown): unknown => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(redactValue);
    // TOML dates are objects without entries of their own.
    if (value === null || typeof value !== "object" || value instanceof Date) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !mentions(key))
        .map(([key, entry]) => [
          key,
          KEY_FIELD.test(key) && isExcludedNumber(entry) ? REPLACEMENT : redactValue(entry),
        ]),
    );
  };
  return { mentions, redact, redactValue };
}
