/**
 * Deterministic restack of a stacked branch with plain git (no agent):
 *
 *   git rebase --onto origin/<new base> <old base tip> <stacked branch>
 *   git push --force-with-lease=<branch>:<expected head>
 *
 * If the rebase conflicts, the new base is merged into the branch instead and
 * pushed with the same lease. A rebase drops merge commits, so once conflict
 * resolution (which merges) has resolved a conflict on the branch, rebasing it
 * hits that conflict again although a merge is clean. The merge is not pushed
 * when the base dropped commits the branch was built on (it would bring them
 * back). After a squash merge, the merge is computed against what the branch
 * was built on, so work the new base has since reverted stays reverted.
 *
 * The rebase runs on a detached HEAD in a checkout the caller provides
 * (fleet mode: a disposable worktree of the repo's bare clone), so the branch
 * is never checked out and no other worktree's branch is touched. A conflict
 * is aborted and pushes nothing.
 */

import { Utils } from "../utils";
import type { RestackResult, StackGit } from "./stack-maintainer";

/** A checkout to restack in, fetched from `origin`, plus its cleanup. */
export interface RestackCheckout {
  cwd: string;
  /** Extra environment for git in this checkout. */
  env?: NodeJS.ProcessEnv;
  release(): Promise<void>;
}

export interface GitStackOptions {
  /** Provide a checkout of `repo` whose `origin/*` refs are freshly fetched. */
  checkout(repo: string): Promise<RestackCheckout>;
  /** Extra environment for git (tests pin identity). */
  env?: NodeJS.ProcessEnv;
}

export type Git = (
  args: string[],
  env?: NodeJS.ProcessEnv,
) => Promise<{ success: boolean; output: string; error?: string }>;

async function revParse(git: Git, ref: string): Promise<string | null> {
  const result = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return result.success ? result.output.trim() : null;
}

async function isAncestor(git: Git, ancestor: string, descendant: string): Promise<boolean> {
  return (await git(["merge-base", "--is-ancestor", ancestor, descendant])).success;
}

function tail(text: string, lines = 6): string {
  return text
    .trim()
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^hint:/i.test(line.trim()))
    .slice(-lines)
    .join(" | ");
}

/**
 * Committer identity for the rebase. The restack checkout is a worktree of a
 * bare clone that nothing configures an identity on, so on a host without a
 * global `user.name`/`user.email` git refuses to commit ("Please tell me who
 * you are"). When no identity resolves, reuse the committer of the branch tip
 * (the identity the task run committed with, e.g. the GitHub App bot); rebase
 * keeps each commit's author either way.
 */
export async function committerEnv(git: Git, head: string): Promise<NodeJS.ProcessEnv | undefined> {
  if ((await git(["var", "GIT_COMMITTER_IDENT"])).success) return undefined;
  const ident = await git(["log", "-1", "--format=%cn%x00%ce", head]);
  const [name = "", email = ""] = ident.success ? ident.output.trim().split("\0") : [];
  if (name === "" || email === "") return undefined;
  return { GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

/** Outcome of {@link rebaseOntoBase}. */
export type RebaseOntoResult =
  | { kind: "rebased"; headSha: string; baseSha: string }
  | { kind: "up-to-date"; baseSha: string }
  | {
      kind: "conflict";
      detail: string;
      /**
       * `false` only when uncommitted work could not be put back and sits in
       * a stash; otherwise `HEAD` and the working tree are as they were.
       */
      intact: boolean;
    };

/**
 * The base tip `head` was built on: the first of `oldBaseCandidates` it
 * contains, else its merge base with `onto`.
 */
async function findOldBase(
  git: Git,
  input: { head: string; ontoSha: string; onto: string; oldBaseCandidates: readonly string[] },
): Promise<string> {
  const { head, ontoSha, onto } = input;
  for (const candidate of input.oldBaseCandidates) {
    const sha = await revParse(git, candidate);
    if (sha && (await isAncestor(git, sha, head))) return sha;
  }
  const mergeBase = await git(["merge-base", ontoSha, head]);
  if (!mergeBase.success) throw new Error(`no merge base between ${onto} and ${head}`);
  return mergeBase.output.trim();
}

/**
 * Rebase the checked-out `HEAD` (`head`) onto `ontoSha`, dropping every commit
 * reachable from the first of `oldBaseCandidates` the branch contains (falling
 * back to the merge base with `onto`). A conflict aborts the rebase and leaves
 * `HEAD` where it was. Shared by the stack maintainer's restack (on a detached
 * checkout) and a stacked run whose base merged mid-run (on its own branch,
 * with `autostash` so uncommitted work survives).
 */
export async function rebaseOntoBase(
  git: Git,
  input: {
    head: string;
    ontoSha: string;
    /** Branch name of `ontoSha`, for messages. */
    onto: string;
    oldBaseCandidates: readonly string[];
    autostash?: boolean;
  },
): Promise<RebaseOntoResult> {
  const { head, ontoSha, onto } = input;
  if (await isAncestor(git, ontoSha, head)) return { kind: "up-to-date", baseSha: ontoSha };

  const oldBase = await findOldBase(git, input);

  const rebase = await git(
    ["rebase", ...(input.autostash ? ["--autostash"] : []), "--onto", ontoSha, oldBase],
    await committerEnv(git, head),
  );
  const unmerged = async () =>
    (await git(["diff", "--name-only", "--diff-filter=U"])).output.trim() !== "";
  if (!rebase.success) {
    const conflicted = await unmerged();
    const output = `${rebase.output}\n${rebase.error ?? ""}`;
    await git(["rebase", "--abort"]);
    if (conflicted || /CONFLICT|could not apply/i.test(output)) {
      return { kind: "conflict", detail: tail(output), intact: true };
    }
    // An untracked file at a path `onto` adds stops git before it detaches
    // HEAD (the autostash leaves untracked files in place), so nothing moved;
    // only a person can decide which copy wins.
    if (/untracked working tree files would be overwritten/i.test(output)) {
      return {
        kind: "conflict",
        detail: `untracked files would be overwritten by ${onto}: ${tail(output)}`,
        intact: true,
      };
    }
    throw new Error(`rebase failed: ${tail(output)}`);
  }
  // The rebase itself applied, but re-applying the autostash conflicted: git
  // left HEAD on the new base, conflict markers in the tree, and the changes
  // in `refs/stash`. Undo the rebase and pop the stash onto the head it was
  // taken from (which applies cleanly), so a conflict always leaves `HEAD`
  // and the working tree as they were.
  if (input.autostash && (await unmerged())) {
    return restoreAfterStashConflict(git, head, onto);
  }
  const rebased = await revParse(git, "HEAD");
  if (!rebased) throw new Error("rebase left no HEAD");
  if (rebased === head) return { kind: "up-to-date", baseSha: ontoSha };
  return { kind: "rebased", headSha: rebased, baseSha: ontoSha };
}

async function restoreAfterStashConflict(
  git: Git,
  head: string,
  onto: string,
): Promise<RebaseOntoResult> {
  const stash = await revParse(git, "refs/stash");
  await git(["reset", "--hard", "--quiet", head]);
  const pop = await git(["stash", "pop", "--quiet"]);
  if (pop.success && !(await git(["diff", "--name-only", "--diff-filter=U"])).output.trim()) {
    return {
      kind: "conflict",
      detail: `re-applying uncommitted changes onto ${onto} conflicted; the branch was left on its original base`,
      intact: true,
    };
  }
  // Should not happen (the stash was taken from `head`); leave a clean tree
  // so nothing commits conflict markers, and name the stash holding the work.
  await git(["reset", "--hard", "--quiet", head]);
  return {
    kind: "conflict",
    detail:
      `re-applying uncommitted changes onto ${onto} conflicted and they could not be restored; ` +
      `they are in git stash ${stash ? stash.slice(0, 12) : "refs/stash"} (\`git stash list\`)`,
    intact: false,
  };
}

/** {@link StackGit} backed by the git CLI. */
export function createGitStack(options: GitStackOptions): StackGit {
  return {
    async restack({ repo, ...input }) {
      const checkout = await options.checkout(repo);
      const git: Git = (args, env) =>
        Utils.executeGitCommand(args, {
          cwd: checkout.cwd,
          env: {
            GIT_EDITOR: "true",
            GIT_SEQUENCE_EDITOR: "true",
            ...checkout.env,
            ...options.env,
            ...env,
          },
        });
      try {
        return await restackIn(git, input);
      } finally {
        await checkout.release();
      }
    },
  };
}

type RestackInput = Omit<Parameters<StackGit["restack"]>[0], "repo">;

async function restackIn(git: Git, input: RestackInput): Promise<RestackResult> {
  const { branch, expectedHeadSha, onto } = input;
  const head = await revParse(git, `refs/remotes/origin/${branch}`);
  if (head !== expectedHeadSha) {
    return {
      kind: "stale",
      detail: `origin/${branch} is ${head ?? "missing"}, expected ${expectedHeadSha}`,
    };
  }
  const ontoSha = await revParse(git, `refs/remotes/origin/${onto}`);
  if (!ontoSha) throw new Error(`origin/${onto} not found`);
  const checkout = await git(["checkout", "--force", "--detach", head]);
  if (!checkout.success) throw new Error(`checkout ${head}: ${checkout.error ?? checkout.output}`);
  const rebase = await rebaseOntoBase(git, {
    head,
    ontoSha,
    onto,
    oldBaseCandidates: input.oldBaseCandidates,
  });
  if (rebase.kind === "up-to-date") return rebase;
  if (rebase.kind === "conflict") return mergeBaseIn(git, input, { head, ontoSha, rebase });
  return pushRestacked(git, input, {
    kind: "restacked",
    headSha: rebase.headSha,
    baseSha: ontoSha,
  });
}

/**
 * The fallback for a conflicting rebase: merge the new base into the branch
 * (on the same detached checkout) and push that. A merge conflict is left for
 * conflict resolution, which the code host's mergeability verdict triggers.
 */
async function mergeBaseIn(
  git: Git,
  input: RestackInput,
  state: { head: string; ontoSha: string; rebase: { detail: string } },
): Promise<RestackResult> {
  const { branch, onto } = input;
  const { head, ontoSha, rebase } = state;
  const committer = await committerEnv(git, head);
  // A merge commit needs an author too; the same fallback identity serves both.
  const identity = committer && {
    ...committer,
    GIT_AUTHOR_NAME: committer.GIT_COMMITTER_NAME,
    GIT_AUTHOR_EMAIL: committer.GIT_COMMITTER_EMAIL,
  };
  const message = `Merge branch '${onto}' into ${branch}`;
  const merge = await tryMerge(git, ontoSha, message, identity);
  if (!merge.clean) return { kind: "conflict", detail: merge.detail };
  const merged = await mergeKeepingDrops(git, input, { head, ontoSha, identity, message });
  if (!merged) return { kind: "conflict", detail: rebase.detail, mergesCleanly: true };
  return pushRestacked(git, input, {
    kind: "restacked",
    headSha: merged,
    baseSha: ontoSha,
    merged: true,
  });
}

/**
 * The commit to push after `HEAD` merged `ontoSha` cleanly, or `null` when
 * pushing a merge would restore work the base dropped.
 */
async function mergeKeepingDrops(
  git: Git,
  input: RestackInput,
  merge: { head: string; ontoSha: string; identity?: NodeJS.ProcessEnv; message: string },
): Promise<string | null> {
  const { head, ontoSha, identity, message } = merge;
  const oldBase = await findOldBase(git, { ...input, head, ontoSha });
  // The new base only moved forward from what the branch was built on, so
  // git's own merge base already accounts for everything it dropped since.
  if (await isAncestor(git, oldBase, ontoSha)) return revParse(git, "HEAD");
  // Otherwise the base PR must have been squash-merged with `oldBase` in it.
  // After a rewrite, a merge would bring the dropped commits back.
  const { mergedBaseHead } = input;
  if (!mergedBaseHead || !(await hasCommit(git, mergedBaseHead))) return null;
  if (!(await isAncestor(git, oldBase, mergedBaseHead))) return null;

  // A squash merge leaves `oldBase` out of git's merge base, so work the new
  // base reverted afterwards would look unchanged and the branch's copy would
  // win. Merge instead a stand-in carrying the new base's tree, whose parents
  // are what the branch already contains: `oldBase` and the merged-in part of
  // the new base. Git then merges against both, as `rebase --onto` would.
  const forks = await git(["merge-base", "--all", head, ontoSha]);
  if (!forks.success) throw new Error(`no merge base between ${input.onto} and ${head}`);
  const parents = [oldBase, ...forks.output.trim().split("\n")].flatMap((sha) => ["-p", sha]);
  const standIn = await git(
    ["commit-tree", `${ontoSha}^{tree}`, ...parents, "-m", "restack merge base"],
    identity,
  );
  if (!standIn.success) throw new Error(`commit-tree: ${standIn.error ?? standIn.output}`);
  const reset = await git(["reset", "--hard", "--quiet", head]);
  if (!reset.success) throw new Error(`reset to ${head}: ${reset.error ?? reset.output}`);
  if (!(await tryMerge(git, standIn.output.trim(), message, identity)).clean) return null;
  // Record the real new base as the second parent, not the stand-in.
  const commit = await git(
    ["commit-tree", "HEAD^{tree}", "-p", head, "-p", ontoSha, "-m", message],
    identity,
  );
  if (!commit.success) throw new Error(`commit-tree: ${commit.error ?? commit.output}`);
  const sha = commit.output.trim();
  const checkout = await git(["checkout", "--force", "--detach", sha]);
  if (!checkout.success) throw new Error(`checkout ${sha}: ${checkout.error ?? checkout.output}`);
  return sha;
}

/** Whether `sha` is available, fetching it when a deleted branch took it along. */
async function hasCommit(git: Git, sha: string): Promise<boolean> {
  if (await revParse(git, sha)) return true;
  await git(["fetch", "--quiet", "origin", sha]);
  return (await revParse(git, sha)) !== null;
}

/** Merge `commit` into `HEAD`; a conflict is aborted and reported. */
async function tryMerge(
  git: Git,
  commit: string,
  message: string,
  identity: NodeJS.ProcessEnv | undefined,
): Promise<{ clean: true } | { clean: false; detail: string }> {
  // --no-verify: like the rebase, run no commit hooks.
  const merge = await git(["merge", "--no-ff", "--no-verify", "-m", message, commit], identity);
  if (merge.success) return { clean: true };
  const conflicted = (await git(["diff", "--name-only", "--diff-filter=U"])).output.trim() !== "";
  const output = `${merge.output}\n${merge.error ?? ""}`;
  await git(["merge", "--abort"]);
  if (!conflicted && !/CONFLICT/i.test(output)) throw new Error(`merge failed: ${tail(output)}`);
  return { clean: false, detail: tail(output) };
}

/** Push the restacked `HEAD`, only if the branch is still where it was read. */
async function pushRestacked(
  git: Git,
  { branch, expectedHeadSha }: RestackInput,
  restacked: Extract<RestackResult, { kind: "restacked" }>,
): Promise<RestackResult> {
  const push = await git([
    "push",
    `--force-with-lease=refs/heads/${branch}:${expectedHeadSha}`,
    "origin",
    `HEAD:refs/heads/${branch}`,
  ]);
  if (!push.success) {
    const output = `${push.output}\n${push.error ?? ""}`;
    // `[remote rejected]` is the server refusing the update (pre-receive hook,
    // branch protection, a token without the `workflows` scope): retrying
    // pushes the same refusal. Only a lease or race failure is stale.
    if (/\[remote rejected\]/i.test(output)) {
      return { kind: "push-rejected", detail: tail(output) };
    }
    if (/stale info|fetch first|non-fast-forward/i.test(output)) {
      return { kind: "stale", detail: tail(output) };
    }
    throw new Error(`push failed: ${tail(output)}`);
  }
  return restacked;
}
