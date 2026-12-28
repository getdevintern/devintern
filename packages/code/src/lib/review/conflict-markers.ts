/**
 * Detects conflict markers a base merge left behind. Git's index only says
 * whether a path was staged, so an agent that runs `git add` on a file still
 * holding `<<<<<<<` looks finished, and `git rerere` records and replays a
 * resolution that kept a stray `>>>>>>>`.
 *
 * Files may legitimately contain marker-like text (docs, fixtures), so a
 * marker line only counts when the merge result has more of it than taking
 * both sides' changes would give. A `=======` line on its own never counts:
 * it is also a Markdown underline, and Git always writes it together with the
 * labelled lines.
 */

import { Utils } from "../utils";

/** Blob ids of one conflicted path by merge side; absent where that side has no file. */
interface ConflictStages {
  base?: string;
  ours?: string;
  theirs?: string;
}

/** What a merge conflicted on, captured before anyone resolves it. */
export interface MergeConflicts {
  workDir: string;
  ours: string;
  theirs: string;
  files: Map<string, ConflictStages>;
}

/** `path` holds markers left over from the conflict in `conflictedPath`. */
export interface LeftoverMarkers {
  path: string;
  /** Differs from `path` when the resolution moved the file. */
  conflictedPath: string;
}

/** Git writes seven characters; `conflict-marker-size` and nested conflicts use more. */
const MARKER_LINE = /^(?:<{7,}|>{7,}|\|{7,}(?= ))(?: .*)?$/;

async function git(workDir: string, args: string[]): Promise<string> {
  const result = await Utils.executeGitCommand(args, { cwd: workDir });
  if (!result.success) throw new Error(`git ${args[0]} failed: ${result.error}`);
  return result.output;
}

/**
 * Record the conflicts of the merge in progress. Paths `git rerere` already
 * staged are included: Git keeps their stages as resolve-undo information.
 */
export async function captureMergeConflicts(workDir: string): Promise<MergeConflicts> {
  const files = new Map<string, ConflictStages>();
  for (const listing of ["--unmerged", "--resolve-undo"]) {
    for (const entry of (await git(workDir, ["ls-files", listing, "-z"])).split("\0")) {
      // "<mode> <sha> <stage>\t<path>"
      const match = /^\d+ ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      const [, sha, stage, path] = match;
      const side = stage === "1" ? "base" : stage === "2" ? "ours" : "theirs";
      files.set(path, { ...files.get(path), [side]: sha });
    }
  }
  return {
    workDir,
    ours: await git(workDir, ["rev-parse", "HEAD"]),
    theirs: await git(workDir, ["rev-parse", "MERGE_HEAD"]),
    files,
  };
}

/** Blob id of the regular file at `path` in `treeish`; submodules, symlinks and directories have none. */
async function fileBlob(
  workDir: string,
  treeish: string,
  path: string,
): Promise<string | undefined> {
  const listed = await git(workDir, ["--literal-pathspecs", "ls-tree", "-z", treeish, "--", path]);
  return /^100\d+ blob ([0-9a-f]+)\t/.exec(listed)?.[1];
}

/** How often each marker line occurs in a blob; empty for binary files, which Git never marks up. */
async function markerLines(
  workDir: string,
  blob: string | undefined,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!blob) return counts;
  const content = await git(workDir, ["cat-file", "blob", blob]);
  if (content.includes("\0")) return counts;
  for (const raw of content.split("\n")) {
    const line = raw.trimEnd();
    if (MARKER_LINE.test(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/**
 * One parent's own version of a conflicted path. The stage blob is needed when
 * that parent has the file under another name, but it is only trusted if the
 * parent really contains it: for a file both sides renamed, Git stores the
 * merged text, markers included, in the stages.
 */
async function parentBlob(
  workDir: string,
  parent: string,
  path: string,
  stage: string | undefined,
): Promise<string | undefined> {
  const own = await fileBlob(workDir, parent, path);
  if (own || !stage) return own;
  const tree = await git(workDir, ["ls-tree", "-r", parent]);
  return tree.includes(` blob ${stage}\t`) ? stage : undefined;
}

/** Whether `blob` has marker lines that merging the two parents' versions does not explain. */
async function hasNewMarkers(
  { workDir, ours, theirs, files }: MergeConflicts,
  conflictedPath: string,
  blob: string,
): Promise<boolean> {
  const found = await markerLines(workDir, blob);
  if (found.size === 0) return false;
  const stages = files.get(conflictedPath) ?? {};
  const inOurs = await markerLines(
    workDir,
    await parentBlob(workDir, ours, conflictedPath, stages.ours),
  );
  const inTheirs = await markerLines(
    workDir,
    await parentBlob(workDir, theirs, conflictedPath, stages.theirs),
  );
  const inBase = await markerLines(workDir, stages.base);
  return [...found].some(([line, count]) => {
    const [a, b] = [inOurs.get(line) ?? 0, inTheirs.get(line) ?? 0];
    return count > Math.max(a, b, a + b - (inBase.get(line) ?? 0));
  });
}

/** Files in `treeish` that neither parent has. */
async function filesNewInMerge(
  { workDir, ours, theirs }: MergeConflicts,
  treeish: string,
): Promise<string[]> {
  const added: string[][] = [];
  for (const parent of [ours, theirs]) {
    const listed = await git(workDir, [
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      "--diff-filter=A",
      "--name-only",
      parent,
      treeish,
    ]);
    added.push(listed.split("\0").filter(Boolean));
  }
  const inBoth = new Set(added[1]);
  return added[0].filter((path) => inBoth.has(path));
}

/**
 * Conflicted files that still hold conflict markers in the merge result. A
 * conflicted path missing from the result was deleted or moved, so files that
 * exist only in the result are checked in its place.
 *
 * @param conflicts - Captured before the resolution
 * @param treeish - The resolved merge: its commit, or the tree about to be committed
 * @throws When git cannot read the merge, so an unchecked result is never taken as clean
 */
export async function findLeftoverMarkers(
  conflicts: MergeConflicts,
  treeish: string,
): Promise<LeftoverMarkers[]> {
  const leftovers: LeftoverMarkers[] = [];
  let created: string[] | undefined;
  for (const conflictedPath of conflicts.files.keys()) {
    let candidates = [conflictedPath];
    if (!(await fileBlob(conflicts.workDir, treeish, conflictedPath))) {
      created ??= await filesNewInMerge(conflicts, treeish);
      candidates = created;
    }
    for (const path of candidates) {
      const blob = await fileBlob(conflicts.workDir, treeish, path);
      if (blob && (await hasNewMarkers(conflicts, conflictedPath, blob))) {
        leftovers.push({ path, conflictedPath });
      }
    }
  }
  return leftovers;
}
