/**
 * Find and remove quotes of excluded runs (task keys, ticket titles, PR URLs)
 * in whatever else is exported.
 */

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

function keyPattern(key: string): string {
  // A bare issue number is only a reference when written like one.
  const number = /^#?(\d+)$/.exec(key)?.[1];
  if (number) return `(?:#|(?:feature|issues)/)${number}(?!\\d)`;
  return `${START}${escape(key)}${END}`;
}

function titlePatterns({ text, explicit }: Title): string[] {
  // Also match the title without its `[Security]` / `[KEY]` tags.
  const untagged = text.replace(/^(?:\s*\[[^\]]*\])+[\s:-]*/, "");
  return [...new Set([text, untagged])].flatMap((variant) => {
    const words = variant.match(new RegExp(`[${WORD}]+`, "gu")) ?? [];
    const joined = words.join(" ");
    // Too short or generic to search for: it would blank unrelated text.
    const specific = explicit ? joined.length >= 4 : words.length >= 2 && joined.length >= 10;
    const usable = specific && !GENERIC_TITLES.has(joined.toLowerCase());
    // No end boundary on long titles: stored titles are often truncated.
    return usable ? [`${START}${words.map(escape).join(GAP)}${joined.length < 40 ? END : ""}`] : [];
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
  const redactValue = (value: unknown): unknown => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(redactValue);
    // TOML dates are objects without entries of their own.
    if (value === null || typeof value !== "object" || value instanceof Date) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !mentions(key))
        .map(([key, entry]) => [key, redactValue(entry)]),
    );
  };
  return { mentions, redact, redactValue };
}
