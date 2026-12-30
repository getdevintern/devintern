/**
 * Whether a delivery branch holds commits that cancel out, so publishing it
 * would open a pull request with no changed files.
 */

import { PRManager } from "../code-host/manager";
import { Utils } from "../utils";

/** Where the check runs, and the code host lookup; overridden in tests. */
interface NetChangeOptions {
  cwd?: string;
  changeRequestState?: PRManager["getChangeRequestState"];
}

/** The part of a delivery the check reads. */
interface NetChangeContext {
  enableGit: boolean;
  createPr: boolean;
  task?: unknown;
  prTargetBranch: string;
}

/**
 * Whether `HEAD` has the same tree as its merge base with the PR target.
 * Comparing trees counts mode-only changes and empty files, and no diff
 * setting (ignored submodules, external drivers) can hide a change.
 *
 * Only the target's branch on `origin` is compared: a local branch of that
 * name can hold commits the pull request would show.
 *
 * @returns False when they differ, or when git cannot tell
 */
async function matchesTarget(target: string, cwd: string | undefined): Promise<boolean> {
  const mergeBase = await Utils.executeGitCommand(
    ["merge-base", `refs/remotes/origin/${target}`, "HEAD"],
    { cwd },
  );
  const base = mergeBase.output.trim();
  if (!mergeBase.success || !base) return false;
  const trees = await Utils.executeGitCommand(["rev-parse", `${base}^{tree}`, "HEAD^{tree}"], {
    cwd,
  });
  if (!trees.success) return false;
  const [baseTree, headTree] = trees.output.trim().split(/\s+/);
  return Boolean(baseTree) && baseTree === headTree;
}

/**
 * Whether the current branch may back an open pull request, which publishing
 * would update: it is on `origin` and the code host does not confirm that it
 * has none open.
 */
async function mayHaveOpenPullRequest(options: NetChangeOptions): Promise<boolean> {
  const { cwd } = options;
  const lookUp =
    options.changeRequestState ??
    ((source: string) => new PRManager().getChangeRequestState(source));
  const branch = await Utils.getCurrentBranch(cwd);
  if (!branch) return true;
  const remote = await Utils.executeGitCommand(
    ["ls-remote", "--heads", "origin", `refs/heads/${branch}`],
    { cwd, timeoutMs: 5000, env: { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" } },
  );
  if (!remote.success) return true;
  if (remote.output.trim() === "") return false;
  try {
    const state = await lookUp(branch);
    return state !== "none" && state !== "closed";
  } catch {
    return true;
  }
}

/**
 * Name the PR target the current branch has no net change against, when
 * publishing would open a new pull request without changed files.
 *
 * @param ctx - The delivery; read at call time, a stacked run's target can move
 * @returns The target branch name, or undefined when the branch should be
 *   published: it has a net change, it may already have an open pull request,
 *   no pull request was requested, or git cannot answer
 */
export async function emptyAgainstTarget(
  ctx: NetChangeContext,
  options: NetChangeOptions = {},
): Promise<string | undefined> {
  if (!(ctx.enableGit && ctx.createPr && ctx.task)) return undefined;
  const target = ctx.prTargetBranch.replace(/^origin\//, "");
  if (!(await matchesTarget(target, options.cwd))) return undefined;
  if (await mayHaveOpenPullRequest(options)) return undefined;
  return target;
}
