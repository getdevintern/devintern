/**
 * A retry can be handed the worktree of the deferred run it continues, with
 * that run's uncommitted work in place (see `workspace/deferred-worktree.ts`).
 * Whether the run really resumes that branch is only known here, in the task
 * process: pickup can decide on a fresh branch, and creating one resets and
 * cleans the checkout. In that case the whole worktree is moved away, work and
 * keep marker included, and the run continues in a new one at the same path.
 */

import { randomUUID } from "crypto";
import { basename, dirname, join } from "path";
import { Utils } from "../utils";
import { hasUncommittedWork } from "../utils/git-stage";
import { withRepoGitLock } from "../utils/repo-git-lock";
import { DEFERRED_KEEP_PREFIX, markWorktreeKept, worktreeKeepReason } from "../utils/worktree-keep";

type SetAsideResult = { ok: true } | { ok: false; message: string };

/**
 * Move the checkout's uncommitted deferred work out of the way, unless the run
 * is about to resume the branch it is on. A no-op in any checkout not marked
 * as holding a deferred run's work, or with nothing uncommitted.
 *
 * @param resumeBranch - Branch the run will try to resume; undefined when it
 *   will create a fresh one
 */
export async function setAsideUnresumedWork(
  resumeBranch: string | undefined,
): Promise<SetAsideResult> {
  const cwd = process.cwd();
  const reason = await worktreeKeepReason(cwd);
  if (!reason?.startsWith(DEFERRED_KEEP_PREFIX)) return { ok: true };
  const work = hasUncommittedWork(cwd);
  if (work.success && !work.dirty) return { ok: true };
  if (resumeBranch && (await Utils.getCurrentBranch(cwd)) === resumeBranch) return { ok: true };

  let remarked = false;
  const refuse = async (error: string | undefined): Promise<SetAsideResult> => {
    // Leave the deferred marker so a later retry can still take the work over.
    if (remarked) await markWorktreeKept(cwd, reason);
    return {
      ok: false,
      message: `This run does not resume the uncommitted work in ${cwd}, and it could not be moved aside (${error}). Nothing was changed; save or move the work by hand.`,
    };
  };
  // Re-marked before the move: from here on no retry may take this work over,
  // wherever a crash leaves it.
  const detail = reason.slice(DEFERRED_KEEP_PREFIX.length);
  if (
    !(await markWorktreeKept(
      cwd,
      `uncommitted work of a deferred run that was not resumed (${detail})`,
    ))
  ) {
    return refuse("could not update its keep marker");
  }
  remarked = true;

  const common = await Utils.executeGitCommand(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd },
  );
  const gitDir = common.output.trim();
  if (!common.success || !gitDir) return refuse(common.error);

  // Bound the name: an already long worktree name must not overflow the 255-byte limit.
  const asideBase = basename(cwd).slice(0, 120);
  const aside = join(dirname(cwd), `${asideBase}-kept-${Date.now()}-${randomUUID()}`);
  const failure = await withRepoGitLock(gitDir, async () => {
    const moved = await Utils.executeGitCommand(["worktree", "move", cwd, aside], { cwd: gitDir });
    if (!moved.success) return moved.error || "git worktree move failed";
    const added = await Utils.executeGitCommand(["worktree", "add", "--detach", cwd, "HEAD"], {
      cwd: aside,
    });
    if (added.success) return undefined;
    await Utils.executeGitCommand(["worktree", "move", aside, cwd], { cwd: gitDir });
    return added.error || "git worktree add failed";
  });
  if (failure) return refuse(failure);

  // The process followed its directory through the rename.
  process.chdir(cwd);
  await Utils.isolateWorktreeHooks(cwd);
  console.warn(
    `⚠️  This run does not resume a deferred run's uncommitted work; moved it to ${aside}`,
  );
  return { ok: true };
}
