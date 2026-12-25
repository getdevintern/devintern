/** The feature branch of a run that only posted a plan. */

import { Utils } from "../../utils";

/**
 * Delete the checked-out feature branch when nothing was committed to it, so
 * the run that implements the plan gets the plain branch name instead of an
 * `-attempt-2`. Best effort: a branch that stays only costs that suffix.
 *
 * @param cwd - The run's checkout (default: the current directory)
 * @returns Whether the branch was deleted
 */
export async function dropUnusedBranch(cwd?: string): Promise<boolean> {
  const git = (...args: string[]) =>
    Utils.executeGitCommand(args, { verbose: false, ...(cwd ? { cwd } : {}) });
  const branch = (await git("symbolic-ref", "--quiet", "--short", "HEAD")).output.trim();
  if (!branch) return false;
  const unpublished = await git("rev-list", "--count", "HEAD", "--not", "--remotes");
  if (!unpublished.success || unpublished.output.trim() !== "0") return false;
  if (!(await git("checkout", "--detach")).success) return false;
  return (await git("branch", "-D", branch)).success;
}
