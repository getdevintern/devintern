/**
 * Save the work of a run a usage limit interrupted. A deferral is not a
 * failure: the retry runs on this machine and continues on the same branch
 * through session pickup, so the work is committed locally and never pushed.
 *
 * Task branches live in the repository's shared ref store, so a local WIP
 * commit survives the removal or pruning of a disposable worktree. Work that
 * cannot be committed (a hook rejected it, conflicts, secret-looking files,
 * `--no-auto-commit`) stays uncommitted, and a worker's worktree is marked to
 * be kept. When that uncommitted work includes secret-looking files, the run
 * is recorded as not resumable (session pickup), because the retry's delivery
 * commit would otherwise include them.
 */

import { WITHHELD_SECRETS_REASON_MARKER } from "../agent/implementation-outcome";
import { isWorkerTaskProcess, runContext } from "../cli/context";
import { isShuttingDown } from "../cli/shutdown-state";
import type { Git } from "../dependencies/stack-git";
import { formatFailureCause } from "../state/run-outcome";
import type { RunFailure, RunWork } from "../state/run-outcome";
import { currentRunBranch, getActiveRunContext } from "../state/run-recorder";
import { finishTaskRun } from "../state/task-run";
import { Utils } from "../utils";
import { hasUncommittedWork, uncommittedWorkPaths } from "../utils/git-stage";
import { markWorktreeKept } from "../utils/worktree-keep";
import { commitUnfinished, isSecretLikePath, listPaths, tail } from "./preserve-work";

/**
 * Marker reason prefix for work a deferred run could not commit. A retry that
 * resumes in the same worktree takes the work over and clears such a marker.
 */
export const DEFERRED_KEEP_PREFIX = "deferred run, uncommitted work: ";

/** What {@link preserveDeferredWork} did. */
type DeferredWork =
  | { kind: "none" }
  | { kind: "committed"; branch: string; note: string }
  | { kind: "kept"; path: string; note: string };

interface PreserveDeferredInput {
  taskKey: string;
  runId?: number;
  /** Branch the run created or resumed; work on any other branch is not its own. */
  branch: string;
  /** False under `--no-auto-commit`: nothing is committed. */
  autoCommit: boolean;
  /** Whether the checkout is a disposable worker worktree. */
  disposable: boolean;
  /** The run's checkout (default: cwd). */
  cwd?: string;
}

/**
 * Commit the checkout's uncommitted work to the run's branch, locally.
 * Never pushes. Git failures are reported as `kept`, not thrown.
 */
export async function preserveDeferredWork(input: PreserveDeferredInput): Promise<DeferredWork> {
  const cwd = input.cwd ?? process.cwd();
  const git: Git = (args, env) => Utils.executeGitCommand(args, { cwd, env });
  const current = (await git(["branch", "--show-current"])).output.trim();
  if (current !== input.branch || (await Utils.isProtectedBranch(current, cwd))) {
    return { kind: "none" };
  }

  const keep = async (detail: string, prefix = DEFERRED_KEEP_PREFIX): Promise<DeferredWork> => {
    if (input.disposable) await markWorktreeKept(cwd, `${prefix}${detail}`);
    console.warn(`⚠️  Leaving this run's uncommitted work in ${cwd} for the retry (${detail})`);
    return { kind: "kept", path: cwd, note: `uncommitted work kept in ${cwd} (${detail})` };
  };

  const work = hasUncommittedWork(cwd);
  if (!work.success) return keep(`git status failed: ${tail(work.error ?? "")}`);
  if (!work.dirty) return { kind: "none" };
  if (!input.autoCommit) return keep("auto-commit is disabled");
  // Committing unmerged paths would save conflict markers as the work.
  const unmerged = await git(["diff", "--name-only", "--diff-filter=U"]);
  if (unmerged.output.trim() !== "") {
    return keep(`unresolved conflicts in ${unmerged.output.trim().split("\n").join(", ")}`);
  }

  const wip = await commitUnfinished(git, cwd, input);
  if ("error" in wip) return keep(`could not commit: ${wip.error}`);
  if (wip.withheld.length > 0) {
    // No takeover prefix: these files are never committed, so the marker stays.
    return keep(`secret-like files not committed: ${listPaths(wip.withheld)}`, "");
  }
  if (wip.committedPaths.length === 0) return { kind: "none" };
  console.log(`💾 Committed unfinished work on '${current}' (${wip.message}); not pushed`);
  return {
    kind: "committed",
    branch: current,
    note: `work committed locally on branch '${current}'; the retry continues from it`,
  };
}

/**
 * Outcome note for secret-looking files still uncommitted in the run's checkout, whatever
 * kept them there. A checkout that cannot be inspected is treated as holding
 * some.
 */
function withheldSecretsNote(): string | undefined {
  if (!currentRunBranch() || !runContext.options?.git) return undefined;
  const cwd = process.cwd();
  const work = uncommittedWorkPaths(cwd);
  if (!work.success) return `${WITHHELD_SECRETS_REASON_MARKER} (could not check)`;
  const secrets = work.paths.filter(isSecretLikePath);
  if (secrets.length === 0) return undefined;
  return `${WITHHELD_SECRETS_REASON_MARKER} (${listPaths(secrets)})`;
}

function workStatus(preserved: DeferredWork): RunWork {
  switch (preserved.kind) {
    case "committed":
      return { status: "saved", ref: preserved.branch };
    case "kept":
      return { status: "kept", ref: preserved.path };
    case "none":
      return { status: "none" };
  }
}

/**
 * Settle the active run after its agent became unavailable (a usage limit, or
 * a CLI that could not start), saving its work first. A run that never started
 * its own agent can still hold work: it takes over what the previous attempt
 * left uncommitted, along with the job of protecting it.
 *
 * @param reason - Outcome reason
 * @param failure - Settles the run `failed` with this classification instead
 *   of `deferred`
 */
export async function finishDeferredRun(reason: string, failure?: RunFailure): Promise<void> {
  const run = getActiveRunContext();
  const branch = currentRunBranch();
  let note: string | undefined;
  let work: RunWork | undefined;
  if (run && branch && runContext.options?.git && !isShuttingDown()) {
    const disposable = isWorkerTaskProcess();
    try {
      const preserved = await preserveDeferredWork({
        taskKey: run.taskKey ?? "task",
        runId: run.id,
        branch,
        autoCommit: runContext.options.autoCommit !== false,
        disposable,
      });
      work = workStatus(preserved);
      if (preserved.kind !== "none") note = preserved.note;
    } catch (error) {
      const cause = formatFailureCause((error as Error).message, 160);
      console.warn(`⚠️  Could not preserve unfinished work: ${cause}`);
      const cwd = process.cwd();
      if (disposable) {
        await markWorktreeKept(cwd, `${DEFERRED_KEEP_PREFIX}${cause}`).catch(() => false);
      }
      note = `uncommitted work kept in ${cwd} (could not preserve it: ${cause})`;
      work = { status: "kept", ref: cwd };
    }
  }
  // After preservation, so what is left uncommitted is what a retry would see.
  const withheld = withheldSecretsNote();
  if (withheld) note = note ? `${note}; ${withheld}` : withheld;
  await finishTaskRun(failure ? "failed" : "deferred", reason, {
    ...(note ? { note } : {}),
    ...(work ? { work } : {}),
    ...(failure ? { failure } : {}),
  });
}
