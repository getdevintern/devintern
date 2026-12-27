/**
 * How DevIntern's own pull requests went, for the advisor: what the code host
 * knows and the worker does not record. Neutral contract; the provider only
 * reads. Holds times, flags and counts, never names, paths or text.
 */

import { z } from "zod";

const CommitFactsSchema = z.object({
  authoredAt: z.number(),
  committedAt: z.number(),
  /** Written by a user account of the host, not by a bot or an unknown address. */
  byUser: z.boolean(),
  /** Same author and committer address as the first commit, which opened the pull request. */
  likeFirst: z.boolean(),
  isMerge: z.boolean(),
  /** Combined CI result; null while there is none. */
  ci: z.enum(["passed", "failed"]).nullable(),
});

const PullFactsSchema = z.object({
  number: z.number(),
  /** Left the draft state for the last time, or opened when it never was a draft. */
  readyAt: z.number(),
  mergedAt: z.number().nullable(),
  /** False for a bot, and when the host does not say who merged it. */
  mergedByPerson: z.boolean(),
  /** Any review ever requested changes, also one dismissed later. */
  changesRequested: z.boolean(),
  /** Someone force-pushed the branch, so its commits do not show all that happened. */
  rewritten: z.boolean(),
  /** CI reported at least one check on the last commit. */
  hasChecks: z.boolean(),
  /** Null when it cannot be told. */
  reverted: z.boolean().nullable(),
  /** Every changed file is documentation or a test; null when not all files are known. */
  docsOrTestsOnly: z.boolean().nullable(),
  /** Oldest first; null when there are too many to read. */
  commits: z.array(CommitFactsSchema).nullable(),
});

export const PullHistorySchema = z.object({
  pulls: z.array(PullFactsSchema),
  /** Whether these are all pull requests asked for. */
  complete: z.boolean(),
});

export type CommitFacts = z.infer<typeof CommitFactsSchema>;
export type PullFacts = z.infer<typeof PullFactsSchema>;
export type PullHistory = z.infer<typeof PullHistorySchema>;

const DOC_FILE = /\.(md|mdx|markdown|rst|adoc)$/i;
const DOC_DIR = /(^|\/)docs?\//i;
const TEST_DIR = /(^|\/)(tests?|__tests__|specs?|e2e)\//i;
const TEST_FILE = /(\.|_|-)(test|spec)s?\.[a-z0-9]+$|(^|\/)test_[^/]+\.py$/i;

/** Whether a path is documentation or a test by its name. */
export function isDocsOrTestPath(path: string): boolean {
  return [DOC_FILE, DOC_DIR, TEST_DIR, TEST_FILE].some((pattern) => pattern.test(path));
}

/** A commit of the default branch. */
export interface BranchCommit {
  sha: string;
  message: string;
  /** The pull request that brought it, when the host knows one. */
  pull?: number;
}

/** What a revert can name a merged pull request by. */
export interface RevertTarget {
  number: number;
  title: string;
  /** Its own commits and the one its merge made. */
  shas: readonly string[];
  /** First lines of its own commits. */
  headlines: readonly string[];
}

const REVERTED_SHA = /\breverts? commit ([0-9a-f]{7,40})\b/gi;
const REVERT_LINE = /^.*\brevert(?:s|ed|ing)?\b.*$/gim;
/** As a whole commit: `Revert "..."`, `revert: ...`, `fix(api): revert ...`. */
const REVERT_HEADLINE = /^(?:\w+(?:\([^)]*\))?!?:\s*)?\W*revert\b/i;
const REVERTED_TITLE = /\brevert:?\s+"(.*)"/i;
/** The forms GitHub writes: `Reverts acme/web#12`, and `Revert "Title (#12)"`. */
const REVERTED_NUMBER = [/\breverts\s+[\w.-]+\/[\w.-]+#(\d+)/i, /\brevert\s+".*\(#(\d+)\)"/i];
const withoutNumber = (title: string) => title.replace(/\s*\(#\d+\)\s*$/, "").trim();

/**
 * Which of these pull requests a later commit reverted. Null when a commit is a
 * revert but does not name what it reverts: it could be any of them.
 *
 * @param commits - Every commit of the default branch since the first of them merged
 */
export function findReverted(
  targets: readonly RevertTarget[],
  commits: readonly BranchCommit[],
): Set<number> | null {
  const pullOf = (sha: string): number | undefined => {
    const start = sha.toLowerCase();
    return (
      targets.find((target) => target.shas.some((own) => own.startsWith(start)))?.number ??
      commits.find((commit) => commit.sha.startsWith(start))?.pull
    );
  };
  const known = new Set([
    ...targets.map((target) => target.number),
    ...commits.flatMap(({ pull }) => (pull === undefined ? [] : [pull])),
  ]);
  /** What a line with the word "revert" names, and whether that is certain to be all. */
  const namedBy = (line: string): { numbers: number[]; named: boolean } => {
    const explicit = REVERTED_NUMBER.flatMap((pattern) => {
      const digits = pattern.exec(line)?.[1];
      return digits === undefined ? [] : [Number(digits)];
    });
    // Any other number may be an issue; only a known pull request counts.
    const mentioned = [...line.matchAll(/#(\d+)\b/g)]
      .map(([, digits]) => Number(digits))
      .filter((number) => known.has(number));
    const title = REVERTED_TITLE.exec(line)?.[1];
    const titled = targets.filter(
      (target) =>
        title !== undefined &&
        [target.title, ...target.headlines].some(
          (own) => withoutNumber(own) === withoutNumber(title),
        ),
    );
    return {
      numbers: [...explicit, ...mentioned, ...titled.map((target) => target.number)],
      named: explicit.length > 0,
    };
  };
  const reverted = new Set<number>();
  for (const { message, pull } of commits) {
    let named = false;
    for (const [, sha = ""] of message.matchAll(REVERTED_SHA)) {
      named = true;
      const number = pullOf(sha);
      // A pull request can take back one of its own commits.
      if (number !== undefined && number !== pull) reverted.add(number);
    }
    for (const [line] of message.matchAll(REVERT_LINE)) {
      const found = namedBy(line);
      // A squashed headline ends with the revert's own number.
      const others = found.numbers.filter((number) => number !== pull);
      if (found.named || others.length > 0) named = true;
      for (const number of others) reverted.add(number);
    }
    if (!named && REVERT_HEADLINE.test(message.split("\n", 1)[0] ?? "")) return null;
  }
  return reverted;
}
