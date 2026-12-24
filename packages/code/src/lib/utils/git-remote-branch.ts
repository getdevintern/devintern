import { Utils } from "./registry";

/**
 * Pick the commit for exactly `ref` out of `git ls-remote` output.
 *
 * `git ls-remote --heads origin <ref>` patterns match ref tails, so a longer
 * ref such as `aaa/refs/heads/<ref>` can supply an earlier line and shadow the
 * real branch. Keep only the line whose ref field equals the ref that was
 * queried.
 *
 * @param output - Combined stdout of `git ls-remote`
 * @param ref - Full ref name, such as `refs/heads/feature/x`
 * @returns The commit SHA for that exact ref, or `undefined` when absent
 */
export function findRemoteRefSha(output: string, ref: string): string | undefined {
  for (const line of output.split("\n")) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref) return sha;
  }
  return undefined;
}

/**
 * Read the commit `origin` has for exactly `refs/heads/<branch>`.
 *
 * Query the full ref and keep only the line whose ref field is that exact ref,
 * because `git ls-remote --heads origin <branch>` also matches longer refs
 * such as `aaa/refs/heads/<branch>`.
 *
 * @param branch - Branch name without the `refs/heads/` prefix
 * @param options - Optional verbosity and git working directory
 * @returns The remote commit SHA, or `undefined` when origin has no such branch
 */
export async function readRemoteBranchTip(
  branch: string,
  options?: { verbose?: boolean; cwd?: string },
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const result = await Utils.executeGitCommand(["ls-remote", "--heads", "origin", ref], {
    verbose: options?.verbose,
    cwd: options?.cwd,
  });
  if (!result.success) return undefined;
  return findRemoteRefSha(result.output, ref);
}

/**
 * Whether publishing HEAD under a lease would only delete published commits.
 *
 * A legitimate amend/rebase leaves HEAD as a rewritten sibling of the
 * published commit. A reset back to an earlier commit makes HEAD a strict
 * ancestor of it: force-pushing that state would remove commits origin already
 * has, which is exactly the non-fast-forward update the lease must not allow.
 *
 * @param publishedSha - Commit origin currently has for the branch
 * @param cwd - Optional git working directory
 * @returns `true` when HEAD is behind (a strict ancestor of) `publishedSha`
 */
export async function headOnlyRemovesPublishedCommit(
  publishedSha: string,
  cwd?: string,
): Promise<boolean> {
  const head = await Utils.executeGitCommand(["rev-parse", "HEAD"], { cwd });
  if (!head.success || head.output.trim() === publishedSha) return false;

  const ancestor = await Utils.executeGitCommand(
    ["merge-base", "--is-ancestor", "HEAD", publishedSha],
    { cwd },
  );
  return ancestor.success;
}
