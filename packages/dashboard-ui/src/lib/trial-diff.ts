/**
 * The diff a trial leaves as a run artifact, as files for the diff view. The
 * worker writes it as one text (`describeTrialDiff` in
 * `packages/code/src/lib/task/trial-result.ts`): a git diff, with a sentence
 * before it that counts the changed files, and more when files were withheld or
 * the diff was cut.
 */

import type { PrDiffFile } from "./agent-prs";

/** Artifact keys of a trial's result. */
export const TRIAL_DIFF_KEY = "trial-diff";
export const TRIAL_REPORT_KEY = "trial-report";

/** Most files listed, as for a pull request. */
export const MAX_TRIAL_DIFF_FILES = 300;

const NO_CHANGES = "The trial changed no files.";
const WITHHELD_HEADING = "Changed, content not shown because the file may hold credentials:";
const FILE_COUNT = /^\[The trial changed (\d+) files?\.\]$/;
const CUT_NOTICE = /^\[This diff was cut: .* The trial changed (\d+) files?\.\]$/;

export type TrialDiff =
  | { kind: "none" }
  /** `totalFiles` is the worker's count: more than `files` when some are missing here. */
  | { kind: "files"; files: PrDiffFile[]; totalFiles: number; cut: boolean }
  /** The worker could not read the diff; `reason` is its explanation. */
  | { kind: "unreadable"; reason: string };

/** A path from a git header: git quotes one with a quote, tab or backslash in it. */
const unquote = (path: string) => path.replace(/\t$/, "").replace(/^"(.*)"$/, "$1");

/** What follows `prefix` on the first header line that has it. */
function headerValue(header: readonly string[], prefix: string): string | undefined {
  const line = header.find((candidate) => candidate.startsWith(prefix));
  return line === undefined ? undefined : unquote(line.slice(prefix.length));
}

function filePath(header: readonly string[]): string | undefined {
  const side = (marker: string) =>
    headerValue(header, marker)?.replace(/^[ab]\//, "") ?? "/dev/null";
  const named = [headerValue(header, "rename to "), side("+++ "), side("--- ")];
  return (
    named.find((path) => path !== undefined && path !== "/dev/null") ??
    // Without content lines (binary, mode change) both sides have the same name.
    /^diff --git "?a\/(.+?)"? "?b\/\1"?$/.exec(header[0] ?? "")?.[1]
  );
}

/** One file from its `diff --git` line on; `complete` is false for the one a cut went through. */
function toFile(lines: readonly string[], complete: boolean): PrDiffFile | null {
  const hunksAt = lines.findIndex((line) => line.startsWith("@@"));
  const header = hunksAt === -1 ? lines : lines.slice(0, hunksAt);
  const path = filePath(header);
  if (path === undefined) return null;
  const has = (prefix: string) => header.some((line) => line.startsWith(prefix));
  const oldPath = headerValue(header, "rename from ");
  const file = {
    path,
    ...(oldPath === undefined ? {} : { oldPath }),
    status: has("new file mode")
      ? "added"
      : has("deleted file mode")
        ? "deleted"
        : oldPath === undefined
          ? "modified"
          : "renamed",
  } as const;
  if (!complete) return { ...file, additions: null, deletions: null, omitted: "too-large" };
  const hunks = hunksAt === -1 ? [] : lines.slice(hunksAt);
  const counts = {
    additions: hunks.filter((line) => line.startsWith("+")).length,
    deletions: hunks.filter((line) => line.startsWith("-")).length,
  };
  if (hunks.length > 0) return { ...file, ...counts, patch: `${lines.join("\n")}\n` };
  const binary = has("Binary files ") || has("GIT binary patch");
  return { ...file, ...counts, omitted: binary ? "binary" : "no-content" };
}

/** Split the artifact's text into files. Only lines are compared: content lines never start a file. */
export function parseTrialDiff(content: string): TrialDiff {
  const text = content.trim();
  if (text === NO_CHANGES) return { kind: "none" };
  const lines = content.split("\n");
  const notice = lines.map((line) => CUT_NOTICE.exec(line)).find((match) => match !== null);
  const cut = notice !== undefined;

  const withheldAt = lines.indexOf(WITHHELD_HEADING);
  const firstFile = lines.findIndex((line) => line.startsWith("diff --git "));
  const intro = firstFile === -1 ? lines : lines.slice(0, firstFile);
  const counted = intro.map((line) => FILE_COUNT.exec(line)).find((match) => match !== null);
  const withheld: PrDiffFile[] = [];
  let unlisted = 0;
  if (withheldAt !== -1 && (firstFile === -1 || withheldAt < firstFile)) {
    for (const line of lines.slice(withheldAt + 1)) {
      if (!line.startsWith("  ")) break;
      const more = /^ {2}and (\d+) more$/.exec(line);
      if (more) unlisted = Number(more[1]);
      else {
        withheld.push({
          path: line.slice(2),
          status: "modified",
          additions: null,
          deletions: null,
          omitted: "credentials",
        });
      }
    }
  }

  const chunks: string[][] = [];
  for (const line of firstFile === -1 ? [] : lines.slice(firstFile)) {
    if (line.startsWith("diff --git ")) chunks.push([line]);
    else if (!CUT_NOTICE.test(line) && line !== "") chunks.at(-1)?.push(line);
  }
  const files = chunks.flatMap((chunk, index) => {
    const file = toFile(chunk, !cut || index < chunks.length - 1);
    return file ? [file] : [];
  });
  const all = [...withheld, ...files];
  if (all.length === 0) return { kind: "unreadable", reason: text || "The diff is empty." };
  return {
    kind: "files",
    files: all.slice(0, MAX_TRIAL_DIFF_FILES),
    totalFiles: notice
      ? Number(notice[1])
      : Math.max(Number(counted?.[1] ?? 0), all.length + unlisted),
    cut,
  };
}
