/** Presentation rules of the agent PR diff view. */

import type { PrDiffFile, PrDiffOmission } from "@/lib/agent-prs";

/** A file with more changed lines than this starts collapsed. */
export const BIG_FILE_LINES = 400;
/** A file whose patch is longer than this starts collapsed (long lines). */
const BIG_FILE_CHARS = 40_000;
/** Changed lines rendered on open, across files; later files start collapsed. */
export const OPEN_LINES_BUDGET = 1500;

const LOCKFILE = /(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|[^/]+\.lock)$/;
/** `*.test.*` and `*.spec.*` names, and anything under a test directory. */
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]*$/;

const OMISSION_TEXT: Record<PrDiffOmission, string> = {
  binary: "Binary file, or no text changes.",
  "no-content": "No content changes (rename or mode change only).",
  "too-large": "Too large to show here.",
  budget: "Not loaded: this pull request is over the diff size limit.",
  credentials: "Not shown: this file may hold credentials.",
  unavailable: "The code host sent no text diff for this file.",
};

export function omissionText(omitted: PrDiffOmission | undefined): string {
  return OMISSION_TEXT[omitted ?? "unavailable"];
}

/**
 * Paths expanded when the view opens: small text diffs, in order, until the
 * line budget is spent. Lockfiles, test files and big files stay collapsed, as
 * do files already marked viewed, which also spend none of the budget.
 */
export function initiallyOpenFiles(
  files: readonly PrDiffFile[],
  viewed: ReadonlySet<string> = new Set(),
): Set<string> {
  const open = new Set<string>();
  let lines = 0;
  for (const file of files) {
    if (viewed.has(file.path)) continue;
    const changed = (file.additions ?? 0) + (file.deletions ?? 0);
    const big = changed > BIG_FILE_LINES || (file.patch?.length ?? 0) > BIG_FILE_CHARS;
    const skipped = LOCKFILE.test(file.path) || TEST_FILE.test(file.path);
    // A file without a patch costs nothing to open and says why it is empty.
    if (file.patch === undefined) open.add(file.path);
    else if (!big && !skipped && lines + changed <= OPEN_LINES_BUDGET) {
      open.add(file.path);
      lines += changed;
    }
  }
  return open;
}

/** Sum of the known per-file counts. */
export function diffTotals(files: readonly PrDiffFile[]): { additions: number; deletions: number } {
  return files.reduce(
    (total, file) => ({
      additions: total.additions + (file.additions ?? 0),
      deletions: total.deletions + (file.deletions ?? 0),
    }),
    { additions: 0, deletions: 0 },
  );
}

/** A piece of prose; `path` is set when the piece is exactly a file's path. */
export interface PathSegment {
  /** Offset in the whole text. */
  start: number;
  text: string;
  path?: string;
}

/** Characters that continue a path, so a match next to one is only part of a name. */
const PATH_CHAR = String.raw`\p{L}\p{N}_/\\@+~*\-`;

/**
 * Split `text` around the given paths where they stand on their own. A path
 * inside a longer one (`src/a.ts` in `lib/src/a.ts` or `src/a.ts.bak`), or cut
 * off by an ellipsis, is left as text. A trailing `.` or `:12` is fine.
 */
export function splitAtPaths(text: string, paths: readonly string[]): PathSegment[] {
  const mentioned = paths.filter((path) => path !== "" && text.includes(path));
  if (mentioned.length === 0) return [{ start: 0, text }];
  const alternatives = mentioned
    // Longest first, so a path with spaces wins over a file named like its end.
    .sort((a, b) => b.length - a.length)
    .map((path) => path.replace(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`))
    .join("|");
  const pattern = new RegExp(
    `(?<![${PATH_CHAR}.])(?:${alternatives})(?![${PATH_CHAR}…]|\\.[${PATH_CHAR}.])`,
    "gu",
  );
  const segments: PathSegment[] = [];
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > end) segments.push({ start: end, text: text.slice(end, match.index) });
    segments.push({ start: match.index, text: match[0], path: match[0] });
    end = match.index + match[0].length;
  }
  if (end < text.length) segments.push({ start: end, text: text.slice(end) });
  return segments;
}
