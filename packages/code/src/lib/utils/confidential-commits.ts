/**
 * Rewrite the messages of a branch's unpublished commits. Used for
 * confidential tasks (DevIntern's own commits already use neutral text, but
 * agents and the hook fixer commit with messages of their own, which may quote
 * the ticket) and for the WIP commits of a stopped run whose work is delivered.
 */

import { executeGitCommand } from "./git-exec";
import { Utils } from "./registry";

export interface RewordCommitsInput {
  /** Message every rewritten commit gets. */
  message: string;
  /** Whether a commit with this (trimmed) message gets `message`. */
  shouldReword: (message: string) => boolean;
  /** Branch the task branch was cut from; its commits are never rewritten. */
  baseBranch?: string;
  cwd?: string;
}

export type RewordCommitsResult =
  | { success: true; rewritten: number }
  | { success: false; error: string };

type RunGit = (args: string[], env?: Record<string, string>) => Promise<string>;

/** Commits on `HEAD` that are on neither `origin` nor the base branch, oldest first. */
async function unpublishedCommits(
  git: RunGit,
  branch: string,
  baseBranch: string | undefined,
  cwd: string | undefined,
): Promise<string[]> {
  const excluded: string[] = [];
  const base = baseBranch?.replace(/^origin\//, "");
  if (base && base !== branch) {
    for (const ref of [`refs/heads/${base}`, `refs/remotes/origin/${base}`]) {
      if (await Utils.gitRefExists(ref, { cwd })) excluded.push(ref);
    }
  }
  const list = await git([
    "rev-list",
    "--reverse",
    "--topo-order",
    "HEAD",
    "--not",
    "--remotes=origin",
    ...excluded,
  ]);
  return list.split("\n").filter(Boolean);
}

/**
 * Recreate `sha`, reworded if selected, on top of its already rewritten
 * parents.
 *
 * @returns The replacement, or `undefined` when the commit can stay as it is
 */
async function rewriteCommit(
  git: RunGit,
  sha: string,
  replaced: ReadonlyMap<string, string>,
  options: Pick<RewordCommitsInput, "message" | "shouldReword"> & { signArgs: string[] },
): Promise<string | undefined> {
  const shown = await git([
    "show",
    "-s",
    "--date=raw",
    "--format=%T%x00%P%x00%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd%x00%B",
    sha,
  ]);
  const [tree = "", parentList = "", an, ae, ad, cn, ce, cd, ...body] = shown.split("\0");
  const parents = parentList.split(" ").filter(Boolean);
  const mapped = parents.map((parent) => replaced.get(parent) ?? parent);
  const original = body.join("\0").trim();
  const { message, shouldReword, signArgs } = options;
  const keep = original === message || !shouldReword(original);
  if (keep && mapped.every((parent, index) => parent === parents[index])) return undefined;
  return git(
    [
      "commit-tree",
      tree,
      ...mapped.flatMap((parent) => ["-p", parent]),
      ...signArgs,
      "-m",
      keep ? original : message,
    ],
    {
      GIT_AUTHOR_NAME: an ?? "",
      GIT_AUTHOR_EMAIL: ae ?? "",
      GIT_AUTHOR_DATE: ad ?? "",
      GIT_COMMITTER_NAME: cn ?? "",
      GIT_COMMITTER_EMAIL: ce ?? "",
      GIT_COMMITTER_DATE: cd ?? "",
    },
  );
}

/**
 * Give the selected commits on the current branch that are on neither `origin`
 * nor the base branch a new message. Trees, parents, authors, committers, and
 * dates are preserved, so the working tree and index are untouched. Commits
 * already on `origin` are published and are never rewritten.
 *
 * @returns How many commits were rewritten, or why they could not be
 */
export async function rewordCommitMessages(
  input: RewordCommitsInput,
): Promise<RewordCommitsResult> {
  const { message, shouldReword, cwd } = input;
  const git: RunGit = async (args, env) => {
    const result = await executeGitCommand(args, { cwd, env });
    if (!result.success) {
      throw new Error(`git ${args[0]} failed: ${(result.error || result.output).trim()}`);
    }
    return result.output.trim();
  };

  try {
    const branch = await git(["branch", "--show-current"]);
    if (!branch || (await Utils.isProtectedBranch(branch, cwd))) {
      return { success: true, rewritten: 0 };
    }
    const head = await git(["rev-parse", "HEAD"]);
    const commits = await unpublishedCommits(git, branch, input.baseBranch, cwd);
    if (commits.length === 0) return { success: true, rewritten: 0 };

    const sign = await executeGitCommand(["config", "--bool", "commit.gpgsign"], { cwd });
    const signArgs = sign.output.trim() === "true" ? ["-S"] : [];
    const replaced = new Map<string, string>();
    for (const sha of commits) {
      const created = await rewriteCommit(git, sha, replaced, { message, shouldReword, signArgs });
      if (created) replaced.set(sha, created);
    }

    const tip = replaced.get(head);
    // Compare-and-swap on the old tip so a concurrent commit is never dropped.
    if (tip) {
      await git(["update-ref", "-m", "devintern: reword commit messages", "HEAD", tip, head]);
    }
    return { success: true, rewritten: replaced.size };
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
}
