/**
 * The merge step of base-branch sync: merge `origin/<baseRef>` into the PR
 * branch inside the review worktree and leave a committed merge behind. A
 * merge ends one of three ways, each with its own function here: it merges
 * cleanly, `git rerere` replays a recorded resolution, or the agent resolves
 * the conflicts. A resolution that still has conflict markers is rejected (see
 * `conflict-markers.ts`). Every path reinstalls dependencies when the merge changed
 * them (see `conflict-dependencies.ts`) and aborts the merge on failure.
 */

import { stripAnsi } from "../observability/worker-logs";
import { isDependencyFile, Utils } from "../utils";
import { hasUncommittedWork, stageWorkTreeChanges } from "../utils/git-stage";
import {
  changedDependencyFiles,
  headBlobIds,
  installIsStale,
  needsInstall,
  reinstallMergedDependencies,
  stagedBlobIds,
} from "./conflict-dependencies";
import { captureMergeConflicts, findLeftoverMarkers } from "./conflict-markers";
import type { LeftoverMarkers, MergeConflicts } from "./conflict-markers";
import { buildConflictPrompt, buildReplayedResolutionFixPrompt } from "./conflict-prompts";
import { withHookOutputFile } from "./hook-output-excerpt";

/** How the resolver's agent transcripts are labelled in the harness logs. */
export const CONFLICT_AGENT_LOG = {
  origin: "conflict_resolution",
  label: "conflict-resolution",
} as const;

/** Runs the conflict/hook-fix agent in a worktree. */
export type ConflictAgentRunner = (
  prompt: string,
  workDir: string,
  verbose: boolean,
  log: typeof CONFLICT_AGENT_LOG,
) => Promise<{ success: boolean; output: string }>;

/** Result of merging the base into the PR branch within one attempt. */
export type MergeAttempt =
  | { kind: "ok"; outcome: "clean" | "resolved" }
  | { kind: "skipped"; message: string }
  | { kind: "aborted"; message: string };

interface MergeParams {
  workDir: string;
  baseRef: string;
  branch: string;
  verbose: boolean;
  agentRunner: ConflictAgentRunner;
  installFatal: boolean;
}

/** One merge in progress: the attempt's inputs plus the pre-merge HEAD. */
interface MergeInProgress extends MergeParams {
  /** `null` when HEAD could not be read before merging. */
  preMergeHead: string | null;
}

/** Hook output as plain text: hook runners (lefthook, turbo) colorize it. */
function hookOutput(error: string | undefined): string {
  return stripAnsi(error ?? "").trim();
}

async function abortMerge(workDir: string): Promise<void> {
  await Utils.executeGitCommand(["merge", "--abort"], { cwd: workDir });
}

/** Whether a merge is still uncommitted (MERGE_HEAD exists). */
async function mergeIsPending(workDir: string): Promise<boolean> {
  const mergeHead = await Utils.executeGitCommand(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
    cwd: workDir,
  });
  return mergeHead.success;
}

/** Paths git still lists as unmerged. */
async function unmergedFiles(workDir: string): Promise<string[]> {
  const unmerged = await Utils.executeGitCommand(["diff", "--name-only", "--diff-filter=U"], {
    cwd: workDir,
  });
  return unmerged.output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Undo a merge that may already be committed: the branch returns to its
 * pre-merge commit. Local only; nothing has been pushed at this point.
 */
async function undoMerge(merge: MergeInProgress): Promise<void> {
  await abortMerge(merge.workDir);
  if (merge.preMergeHead) {
    await Utils.executeGitCommand(["reset", "--hard", merge.preMergeHead], { cwd: merge.workDir });
  }
}

/**
 * Undo the merge when its result still has conflict markers, whether it is
 * staged or already committed. `resolver` names who left them.
 */
async function rejectLeftoverMarkers(
  merge: MergeInProgress,
  conflicts: MergeConflicts,
  resolver: "agent" | "replayed resolution",
): Promise<MergeAttempt | null> {
  let leftovers: LeftoverMarkers[];
  try {
    let result = "HEAD";
    if (await mergeIsPending(merge.workDir)) {
      const tree = await Utils.executeGitCommand(["write-tree"], { cwd: merge.workDir });
      if (!tree.success) throw new Error(`git write-tree failed: ${tree.error}`);
      result = tree.output;
    }
    leftovers = await findLeftoverMarkers(conflicts, result);
  } catch (error) {
    await undoMerge(merge);
    const reason = error instanceof Error ? error.message : String(error);
    return {
      kind: "aborted",
      message: `could not check the merge for conflict markers: ${reason}; merge aborted`,
    };
  }
  if (leftovers.length === 0) return null;

  // `git rerere` may have recorded this resolution; replaying it would fail
  // every retry before the agent sees the conflict. It needs the index as it
  // is now, so forget before undoing. Fails harmlessly when nothing is recorded.
  for (const path of new Set(leftovers.map((leftover) => leftover.conflictedPath))) {
    await Utils.executeGitCommand(["--literal-pathspecs", "rerere", "forget", "--", path], {
      cwd: merge.workDir,
    });
  }
  await undoMerge(merge);
  const paths = [...new Set(leftovers.map((leftover) => leftover.path))];
  const listed = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ", …" : "");
  return {
    kind: "aborted",
    message: `${resolver} left conflict markers in ${listed}; merge aborted`,
  };
}

/**
 * Dependency files that differ from the pre-merge HEAD. Without a pre-merge
 * revision the diff cannot be scoped; fall back to treating dependency files
 * as changed (reinstalling is the safe side).
 */
async function dependencyChanges(merge: MergeInProgress): Promise<string[] | null> {
  return merge.preMergeHead
    ? await changedDependencyFiles(merge.workDir, merge.preMergeHead)
    : null;
}

/** Run the agent on the in-progress merge; a thrown run aborts the merge. */
async function runAgentOnMerge(
  merge: MergeInProgress,
  prompt: string,
): Promise<{ success: boolean; output: string }> {
  try {
    return await merge.agentRunner(prompt, merge.workDir, merge.verbose, CONFLICT_AGENT_LOG);
  } catch (error) {
    await abortMerge(merge.workDir);
    throw error;
  }
}

/**
 * Stage the resolved tree and create the merge commit (which runs pre-commit
 * hooks). `beforeCommit` runs between staging and committing; an aborted
 * result from it, like a staging or commit failure, aborts the merge.
 */
async function commitPendingMerge(
  workDir: string,
  beforeCommit: () => Promise<MergeAttempt | null>,
): Promise<MergeAttempt | null> {
  const staged = stageWorkTreeChanges(workDir);
  if (!staged.success) {
    await abortMerge(workDir);
    return { kind: "aborted", message: `staging failed: ${staged.error}` };
  }
  const blocked = await beforeCommit();
  if (blocked) return blocked;
  const commit = await Utils.executeGitCommand(["commit", "--no-edit"], { cwd: workDir });
  if (!commit.success) {
    await abortMerge(workDir);
    return { kind: "aborted", message: `merge commit failed: ${hookOutput(commit.error)}` };
  }
  return null;
}

/**
 * Hand a `git rerere`-replayed merge whose commit failed the pre-commit hook
 * to the agent, then make sure the merge ends up committed with nothing left
 * unmerged. Aborts the merge on any failure.
 */
async function finishReplayedMergeWithAgent(
  merge: MergeInProgress,
  conflicts: MergeConflicts,
  hookError: string | undefined,
): Promise<MergeAttempt> {
  console.log(
    `⚠️  Commit hooks rejected the replayed resolution of origin/${merge.baseRef}; handing to the agent`,
  );
  const output = hookOutput(hookError);
  const agentResult = await withHookOutputFile(output, (hookOutputPath) =>
    runAgentOnMerge(
      merge,
      buildReplayedResolutionFixPrompt({
        baseRef: merge.baseRef,
        branch: merge.branch,
        hookError: output,
        hookOutputPath,
      }),
    ),
  );

  // Trust the tree, not the agent's word.
  const stillConflicted = (await unmergedFiles(merge.workDir)).length > 0;
  if (!agentResult.success || stillConflicted) {
    await abortMerge(merge.workDir);
    return {
      kind: "aborted",
      message: !agentResult.success
        ? "agent run failed after commit hooks rejected the replayed merge resolution; merge aborted"
        : "agent left unresolved conflicts; merge aborted",
    };
  }

  const rejectMarkers = () => rejectLeftoverMarkers(merge, conflicts, "agent");
  // When the agent fixed the tree but did not commit, finish the merge.
  const failed = (await mergeIsPending(merge.workDir))
    ? await commitPendingMerge(merge.workDir, rejectMarkers)
    : await rejectMarkers();
  if (failed) return failed;
  return { kind: "ok", outcome: "resolved" };
}

/**
 * Reinstall after the merge changed dependency files. Returns an aborted
 * result (after aborting a pending merge when `abortPending`) on failure.
 */
async function reinstallOrAbort(
  merge: MergeInProgress,
  changed: string[] | null,
  step: { failureContext: string; abortPending: boolean; keep?: string[] },
): Promise<MergeAttempt | null> {
  const install = await reinstallMergedDependencies({
    workDir: merge.workDir,
    verbose: merge.verbose,
    changed,
    fatal: merge.installFatal,
    keep: step.keep,
  });
  if (install.success) return null;
  if (step.abortPending) await abortMerge(merge.workDir);
  return {
    kind: "aborted",
    message: `dependency install ${step.failureContext} origin/${merge.baseRef} failed: ${install.error}`,
  };
}

/**
 * `git merge` succeeded (it runs no pre-commit hook). Skip when there is
 * nothing new; otherwise reinstall changed dependencies before the pre-push
 * hook and any hook-fix agent run.
 */
async function finishCleanMerge(merge: MergeInProgress): Promise<MergeAttempt> {
  // Includes the already-up-to-date case: nothing to push, nothing to say.
  const work = hasUncommittedWork(merge.workDir);
  const ahead = await Utils.executeGitCommand(
    ["rev-list", "--count", `origin/${merge.branch}..HEAD`],
    { cwd: merge.workDir },
  );
  if (work.success && !work.dirty && ahead.output.trim() === "0") {
    return { kind: "skipped", message: "already up to date with base" };
  }
  console.log(`✅ origin/${merge.baseRef} merged cleanly`);
  const changed = await dependencyChanges(merge);
  if (needsInstall(changed)) {
    const aborted = await reinstallOrAbort(merge, changed, {
      failureContext: "after merging",
      abortPending: false,
    });
    if (aborted) return aborted;
  }
  return { kind: "ok", outcome: "clean" };
}

/**
 * `git merge` failed with no unmerged paths: either it failed for a
 * non-conflict reason (e.g. dirty tree) or `git rerere` auto-staged a
 * previously recorded resolution (the merge command still exits non-zero).
 * MERGE_HEAD distinguishes the two; a replayed resolution is committed.
 */
async function commitReplayedResolution(
  merge: MergeInProgress,
  mergeError: string | undefined,
): Promise<MergeAttempt> {
  if (!(await mergeIsPending(merge.workDir))) {
    await abortMerge(merge.workDir);
    return { kind: "aborted", message: `merge failed: ${mergeError}` };
  }
  console.log(`♻️  Conflicts auto-resolved from a previous identical merge; committing`);
  const conflicts = await captureMergeConflicts(merge.workDir);
  const staged = stageWorkTreeChanges(merge.workDir);
  if (!staged.success) {
    await abortMerge(merge.workDir);
    return { kind: "aborted", message: `staging failed: ${staged.error}` };
  }
  const rejected = await rejectLeftoverMarkers(merge, conflicts, "replayed resolution");
  if (rejected) return rejected;
  // The commit below runs pre-commit hooks: install the merged lockfile first.
  const changed = await dependencyChanges(merge);
  if (needsInstall(changed)) {
    const aborted = await reinstallOrAbort(merge, changed, {
      failureContext: "after merging",
      abortPending: true,
    });
    if (aborted) return aborted;
  }
  const commit = await Utils.executeGitCommand(["commit", "--no-edit"], { cwd: merge.workDir });
  if (!commit.success) {
    // The replayed resolution failed the pre-commit hook. Aborting here
    // would loop forever: every retry replays the same recorded resolution
    // and hits the same hook failure without the agent ever seeing it.
    return await finishReplayedMergeWithAgent(merge, conflicts, commit.error);
  }
  return { kind: "ok", outcome: "resolved" };
}

/**
 * Hand the conflicted files to the agent and make sure the merge ends up
 * committed with the installed dependencies matching the committed ones.
 */
async function resolveConflictsWithAgent(
  merge: MergeInProgress,
  conflictedFiles: string[],
): Promise<MergeAttempt> {
  const conflictedDependencyFiles = conflictedFiles.filter(isDependencyFile);
  // What the worker installed for, as staged blob ids; `null` = nothing
  // installed since worktree preparation (pre-merge dependencies).
  let installedFor: Map<string, string> | null = null;
  if (conflictedDependencyFiles.length === 0) {
    // The merged manifests/lockfiles are already resolved in the index, so
    // install them now: the agent and its commit hooks then run with the
    // merged toolchain. Conflicted files are left untouched for the agent.
    const changed = await dependencyChanges(merge);
    if (needsInstall(changed)) {
      const aborted = await reinstallOrAbort(merge, changed, {
        failureContext: "after merging",
        abortPending: true,
        keep: conflictedFiles,
      });
      if (aborted) return aborted;
      installedFor = await stagedBlobIds(merge.workDir, changed ?? []);
    }
  }

  const conflicts = await captureMergeConflicts(merge.workDir);
  console.log(`⚔️  ${conflictedFiles.length} conflicted file(s); handing to the agent`);
  const agentResult = await runAgentOnMerge(
    merge,
    buildConflictPrompt({
      baseRef: merge.baseRef,
      branch: merge.branch,
      conflictedFiles,
      conflictedDependencyFiles,
    }),
  );

  // Trust the tree, not the agent's word: nothing may be left unmerged.
  const stillConflicted = (await unmergedFiles(merge.workDir)).length > 0;
  const pending = await mergeIsPending(merge.workDir);

  if (!agentResult.success || stillConflicted) {
    await abortMerge(merge.workDir);
    return {
      kind: "aborted",
      message: !agentResult.success
        ? "agent run failed; merge aborted"
        : "agent left unresolved conflicts; merge aborted",
    };
  }

  if (pending) {
    // Agent resolved but did not commit; finish the merge. The commit runs
    // pre-commit hooks, so install the resolved dependencies first (the
    // agent may have skipped the install the prompt asked for).
    const failed = await commitPendingMerge(merge.workDir, async () => {
      const rejected = await rejectLeftoverMarkers(merge, conflicts, "agent");
      if (rejected) return rejected;
      const resolvedChanges = await dependencyChanges(merge);
      if (!(await installIsStale(merge.workDir, installedFor, resolvedChanges, stagedBlobIds))) {
        return null;
      }
      const aborted = await reinstallOrAbort(merge, resolvedChanges, {
        failureContext: "after resolving the merge with",
        abortPending: true,
      });
      if (aborted) return aborted;
      if (resolvedChanges) {
        installedFor = await stagedBlobIds(merge.workDir, resolvedChanges);
      }
      return null;
    });
    if (failed) return failed;
  } else {
    const rejected = await rejectLeftoverMarkers(merge, conflicts, "agent");
    if (rejected) return rejected;
  }

  // The merge is committed. Before push (pre-push hook, hook-fix agent),
  // make sure the installed dependencies match the committed ones: either
  // nothing was installed yet (a dependency file was conflicted) or the
  // agent's resolution changed a dependency file after the pre-agent install.
  // Pre-commit hooks that rewrote a lockfile also show up here.
  const committedChanges = await dependencyChanges(merge);
  if (await installIsStale(merge.workDir, installedFor, committedChanges, headBlobIds)) {
    const aborted = await reinstallOrAbort(merge, committedChanges, {
      failureContext: "after resolving the merge with",
      abortPending: false,
    });
    if (aborted) return aborted;
  }
  return { kind: "ok", outcome: "resolved" };
}

/**
 * Merge `origin/<baseRef>` into the worktree, resolving conflicts with the
 * agent when needed. Returns an abort/skip outcome instead of commenting so the
 * caller owns the `failWith` side effects.
 *
 * Dependencies were installed from the PR branch's lockfile during worktree
 * preparation, so when the merge changes a manifest or lockfile they are
 * reinstalled before anything else runs against them. Ordering:
 * - Clean merge: `git merge` commits immediately (it runs no pre-commit
 *   hook), then dependencies are reinstalled before returning, i.e. before
 *   the pre-push hook and any hook-fix agent.
 * - rerere auto-resolution: reinstall before the worker's `git commit`
 *   (which runs pre-commit hooks). If the hooks reject the replayed
 *   resolution, the agent gets the hook output and finishes the merge.
 * - Conflicts with no dependency file among them: the merged lockfile is
 *   already in the index, so it is installed before the agent runs; the
 *   agent and its commit hooks use the merged toolchain.
 * - A conflicted dependency file: there is no installable lockfile until the
 *   agent resolves it, so the prompt tells the agent to install before
 *   committing. If the agent leaves the merge uncommitted, the worker
 *   installs the resolved files before its own `git commit`; otherwise it
 *   reinstalls after the agent's commit, before push.
 * After the agent, the worker also reinstalls whenever the committed
 * dependency files differ from what it last installed.
 *
 * `installFatal` is whether the worktree preparation install succeeded; only
 * then is a failed reinstall a regression worth aborting the sync for.
 */
export async function attemptMerge(params: MergeParams): Promise<MergeAttempt> {
  // Worktree preparation installs dependencies, and installers can rewrite
  // tracked files (e.g. `bun install` normalizing `bun.lock`), leaving the
  // tree dirty. `git merge` then refuses to start ("local changes would be
  // overwritten"), even though there is nothing to preserve in this
  // disposable worktree. Discard uncommitted tracked changes before
  // merging; untracked install output (node_modules) is left intact.
  await Utils.executeGitCommand(["reset", "--hard", "HEAD"], {
    verbose: false,
    cwd: params.workDir,
  });

  const preMerge = await Utils.executeGitCommand(["rev-parse", "HEAD"], { cwd: params.workDir });
  const merge: MergeInProgress = {
    ...params,
    preMergeHead: preMerge.success ? preMerge.output.trim() : null,
  };

  const result = await Utils.executeGitCommand(["merge", `origin/${params.baseRef}`, "--no-edit"], {
    cwd: params.workDir,
    verbose: params.verbose,
  });
  if (result.success) return await finishCleanMerge(merge);

  const conflictedFiles = await unmergedFiles(params.workDir);
  if (conflictedFiles.length === 0) return await commitReplayedResolution(merge, result.error);
  return await resolveConflictsWithAgent(merge, conflictedFiles);
}
