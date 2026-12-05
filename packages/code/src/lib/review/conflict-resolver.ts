import { redactText } from "@devintern/utils";

import { assertCurrentGitLabOrigin } from "../code-host/change-origin";
import { decideBaseChurn, readBaseTip } from "./base-churn";
import { createConflictChangeAdapter } from "./conflict-change-adapter";
import type { ChangeRequestInfo } from "./conflict-change-adapter";
/**
 * Merge-conflict resolution for the agent's own PRs, plus teammates' PRs in
 * repos opted into team-PR base sync (`sync_team_prs = true`).
 *
 * When a watched PR falls behind its base and GitHub reports it conflicting
 * (`mergeable_state: "dirty"`), the worker merges the base branch into the PR
 * branch inside the review worktree. A clean merge is committed and pushed
 * directly; a conflicted merge hands the conflicted files to the agent to
 * resolve, then verifies nothing is left unmerged before pushing.
 *
 * Landing the fix is verified, not assumed: after a successful push the PR is
 * re-fetched (bounded window) to confirm GitHub sees the merge commit and no
 * longer reports conflicts, transient push rejections trigger a bounded
 * refresh-and-retry of the merge+push, and every failure path posts a comment
 * on the PR so a silent dead-end is impossible.
 *
 * Guardrails: automatic runs only reach PRs the review poller selects — the
 * agent's own PRs (its watch list) and, per opted-in repo, open non-draft
 * same-repo PRs by team members (`author_association` OWNER/MEMBER/
 * COLLABORATOR/MAINTAIN, run only under an explicit agent sandbox); fork
 * PRs are skipped, and pushes are never forced — retries
 * always build on top of whatever is actually published, so a human push
 * that lands mid-resolution is incorporated rather than fought.
 *
 * Idempotency: the push is the only remote mutation, and every attempt
 * rebuilds it from a freshly fetched remote tip (`prepareReviewWorktree`
 * resets the branch to `origin/<branch>`) then pushes fast-forward-only. So
 * re-running after an interruption at any point converges on the same
 * published state: before the merge the merge is recomputed; after a local
 * commit but before the push the local work is discarded and rebuilt; after
 * the push the merge is already an ancestor of the branch tip, so
 * {@link attemptMerge} reports "already up to date" and returns `skipped`
 * without re-running the agent or re-writing the remote. The expected-head
 * lease and the non-fast-forward checks in `Utils.pushCurrentBranch` are the
 * explicit guards that keep a concurrent human push from being overwritten.
 */

import { runAgent } from "./address";
import { parseChangeRequestUrl } from "../code-host/index";
import type { PullRequestInfo } from "../code-host/github/reviews-types";
import { stripAnsi } from "../observability/worker-logs";
import { untrustedContentBlock } from "../prompts/untrusted-content";
import { isDependencyFile, Utils } from "../utils";
import { hasStagedChanges, hasUncommittedWork, stageWorkTreeChanges } from "../utils/git-stage";

export interface ResolveConflictsOptions {
  verbose?: boolean;
  /** Skip pushing (dry runs / tests). */
  noPush?: boolean;
  /** Skip the PR outcome comment (tests). */
  noComment?: boolean;
  /** Source repository directory (defaults to the current directory). */
  cwd?: string;
  /** Injected agent runner (tests). Defaults to the shared review agent. */
  agentRunner?: (
    prompt: string,
    workDir: string,
    verbose: boolean,
  ) => Promise<{ success: boolean; output: string }>;
  /** Injected PR fetch (tests). Defaults to the GitHub API. */
  fetchPr?: (owner: string, repo: string, prNumber: number) => Promise<PullRequestInfo>;
  /**
   * Injected PR commenter (tests). Defaults to posting an issue comment on
   * the pull request via the GitHub API.
   */
  prCommenter?: (body: string) => Promise<void>;
  /** Abort safely if polling eligibility became stale before execution. */
  expectedHeadSha?: string;
  /**
   * Advisory only: GitHub's PR API reports a stale `base.sha` until it
   * recomputes the PR, so a mismatch against the fetched ref is logged, not
   * treated as a race — the fetched tip is what gets merged.
   */
  expectedBaseSha?: string;
  /**
   * Post-push verification: total re-fetches of the PR while waiting for
   * GitHub to recompute mergeability (default 4).
   */
  verifyAttempts?: number;
  /** Wait between post-push verification fetches in ms (default 3000). */
  verifyDelayMs?: number;
}

export interface ResolveConflictsResult {
  /** `resolved` = merge pushed; `clean` = base merged without conflicts. */
  outcome: "clean" | "resolved" | "skipped" | "failed" | "deferred";
  message: string;
  /** How far a failed resolution got; determines whether the PR was touched. */
  failureKind?: FailureKind;
}

/** Build the agent prompt for resolving a conflicted merge. */
export function buildConflictPrompt(options: {
  baseRef: string;
  branch: string;
  conflictedFiles: string[];
  /**
   * Conflicted dependency manifests/lockfiles. The worker cannot install a
   * lockfile that still has conflict markers, so the agent must reinstall
   * after resolving them and before committing (the commit runs hooks).
   */
  conflictedDependencyFiles?: string[];
}): string {
  const dependencyStep =
    options.conflictedDependencyFiles && options.conflictedDependencyFiles.length > 0
      ? `
4. Dependency manifests or lockfiles are among the conflicted files. Once they are
   resolved, run the project's dependency install (for example \`bun install\`) BEFORE
   committing, so commit hooks (formatters, linters) run with the merged toolchain
   rather than the branch's older one.`
      : "";
  const commitStep = dependencyStep ? "5" : "4";
  const finalStep = dependencyStep ? "6" : "5";
  return `# Resolve Merge Conflicts

A merge of \`origin/${options.baseRef}\` into \`${options.branch}\` is in progress in this
repository and stopped on conflicts. Your job is to finish the merge.

Conflicted files:

${untrustedContentBlock(options.conflictedFiles.map((f) => `- ${f}`).join("\n"), "conflicted files")}

Instructions:
1. Inspect each conflicted file (\`git status\`, \`git diff\`) and resolve the conflict
   markers. Preserve the intent of BOTH sides: the branch's changes and the base's
   changes both belong in the result unless they are genuinely mutually exclusive —
   in that case prefer the base branch's newer conventions and adapt the branch's
   change to them.
2. Watch for semantic conflicts that merge cleanly textually but break the build
   (renamed functions, changed signatures, moved files). Check call sites of
   anything the base renamed or removed.
3. Run the project's typecheck and affected tests if available to verify the result.${dependencyStep}
${commitStep}. Stage only real work, then complete the merge commit:
   git add -u
   git add <path>   # for each new file you intentionally created (e.g. a split-out module)
   git commit --no-edit
   \`git add -u\` marks every resolved conflict and records deletions. Never stage the
   whole tree or every untracked entry in bulk: the sandbox mounts placeholder entries
   (\`.bashrc\`, \`.profile\`, \`.gitconfig\`, \`.claude/…\`, …) into the worktree root;
   git cannot stage them, and they must never be committed.
${finalStep}. Do NOT push. Do NOT amend or rebase existing commits. Do NOT abort the merge.

When you are done, every conflict must be resolved and the merge commit created.`;
}

/** How many times a failed pre-push hook may be handed to the agent for fixing. */
const MAX_HOOK_FIX_ATTEMPTS = 2;

/** Characters of raw hook error output included in the agent's fix prompt. */
const HOOK_ERROR_PROMPT_LENGTH = 1500;

/** Build the agent prompt for fixing a failed pre-push hook on the merge commit. */
export function buildHookFixPrompt(options: { branch: string; hookError: string }): string {
  const rawError = options.hookError.trim();
  const excerpt =
    rawError.length > HOOK_ERROR_PROMPT_LENGTH
      ? `…${rawError.slice(-HOOK_ERROR_PROMPT_LENGTH)}`
      : rawError;
  return `# Fix Pre-Push Hook Failures

A \`git push\` of \`${options.branch}\` was rejected by a pre-push hook. The branch
carries a merge commit that has NOT been published yet.

Hook error output (may be truncated):

${untrustedContentBlock(
  excerpt || "(no output captured — run the project's check scripts to reproduce)",
  "pre-push hook output",
)}

Instructions:
1. Reproduce the failing checks with the project's own scripts (lint, format,
   typecheck, tests) and fix the underlying issues. Change as little as possible.
2. Stage only real work: \`git add -u\` for changed and deleted tracked files, plus
   \`git add <path>\` for each new file you intentionally created. Never stage the
   whole tree or every untracked entry in bulk: the sandbox mounts placeholder entries
   (\`.bashrc\`, \`.profile\`, \`.gitconfig\`, \`.claude/…\`, …) into the worktree root;
   git cannot stage them, and they must never be committed.
3. Fold the fixes into the existing commit with \`git commit --amend --no-edit\`
   (only if there is anything to fold in — the commit is a merge commit and must
   keep both parents).
4. Do NOT push. Do NOT rebase, reset, or create new commits beyond the amend.
5. Do NOT abort or undo the merge.

When you are done, the failing checks must pass locally and the working tree
must be clean.`;
}

/**
 * Build the agent prompt for a merge whose conflicts `git rerere` resolved
 * from a recorded resolution but whose commit the pre-commit hook rejected.
 * The recorded resolution can be stale or incomplete (e.g. captured from an
 * earlier attempt that was interrupted before it fixed a semantic conflict),
 * so retrying the same commit would fail the same way every time.
 */
export function buildReplayedResolutionFixPrompt(options: {
  baseRef: string;
  branch: string;
  hookError: string;
}): string {
  const rawError = options.hookError.trim();
  const excerpt =
    rawError.length > HOOK_ERROR_PROMPT_LENGTH
      ? `…${rawError.slice(-HOOK_ERROR_PROMPT_LENGTH)}`
      : rawError;
  return `# Finish a Merge Rejected by Commit Hooks

A merge of \`origin/${options.baseRef}\` into \`${options.branch}\` is in progress in this
repository. Its conflicts were resolved automatically by \`git rerere\` from a previously
recorded resolution, but \`git commit\` was rejected by a pre-commit hook. The recorded
resolution may be incomplete or out of date. Your job is to finish the merge.

Hook error output (may be truncated):

${untrustedContentBlock(
  excerpt || "(no output captured — run the project's check scripts to reproduce)",
  "pre-commit hook output",
)}

Instructions:
1. Review the merge result (\`git diff --cached HEAD\`), especially the files that had
   conflicts. Preserve the intent of BOTH sides.
2. Watch for semantic conflicts that merge cleanly textually but break the build
   (renamed functions, changed signatures, new required fields). Reproduce the failing
   checks with the project's own scripts (lint, format, typecheck, tests) and fix them.
3. Stage only real work, then complete the merge commit:
   git add -u
   git add <path>   # for each new file you intentionally created
   git commit --no-edit
   Never stage the whole tree or every untracked entry in bulk: the sandbox mounts
   placeholder entries (\`.bashrc\`, \`.profile\`, \`.gitconfig\`, \`.claude/…\`, …) into the
   worktree root; git cannot stage them, and they must never be committed.
4. Do NOT push. Do NOT amend or rebase existing commits. Do NOT abort the merge.

When you are done, the failing checks must pass locally and the merge commit must exist.`;
}

/**
 * Fold leftover working-tree changes from a hook-fix agent run into the merge
 * commit (amend keeps both parents). A no-op when the tree is already clean.
 *
 * @returns `true` when changes were found and successfully amended in.
 */
async function amendHookFixIntoMergeCommit(workDir: string): Promise<boolean> {
  const work = hasUncommittedWork(workDir);
  if (!work.success || !work.dirty) {
    return false;
  }
  const staged = stageWorkTreeChanges(workDir);
  if (!staged.success) {
    console.warn(`⚠️  Could not stage hook-fix changes: ${staged.error}`);
    return false;
  }
  // Only sandbox placeholders changed: nothing to amend into the merge commit.
  if (!hasStagedChanges(workDir).staged) {
    return false;
  }
  const amend = await Utils.executeGitCommand(["commit", "--amend", "--no-edit"], {
    cwd: workDir,
  });
  return amend.success;
}

/**
 * How many times the merge+push cycle may restart when a push is rejected
 * because the branch moved underneath us (or was rejected transiently).
 * Each retry re-fetches the branch and rebuilds the merge on top of it, so
 * a human push that lands mid-resolution is incorporated instead of fought.
 */
const MAX_SYNC_ATTEMPTS = 3;

/** Post-push verification defaults: fetches and spacing between them. */
const DEFAULT_VERIFY_ATTEMPTS = 4;
const DEFAULT_VERIFY_DELAY_MS = 5_000;

/**
 * Merge rounds allowed in one run when the base keeps advancing after a push
 * (GitHub still reports conflicts and `origin/<base>` has a new tip).
 */
const MAX_BASE_ROUNDS = 3;

/** Failure comment variants, matched to how far the resolution got. */
export type FailureKind =
  /** Nothing started (worktree/fetch problems); no changes were made. */
  | "setup"
  /** The merge was rolled back locally (agent failure, bad tree). */
  | "aborted"
  /** A merge exists locally but never reached the PR. */
  | "push-failed"
  /** The push was accepted, but GitHub could not confirm a healthy PR. */
  | "landed-but-unconfirmed"
  /** The base kept advancing after each pushed merge until the round cap. */
  | "base-churn";

function failureCommentBody(
  kind: FailureKind,
  baseRef: string,
  detail: string,
  providerLabel = "code host",
): string {
  switch (kind) {
    case "setup":
      return `⚠️ devintern tried to sync this branch with \`${baseRef}\` but could not start safely (${detail}). No changes were made; manual resolution needed.`;
    case "aborted":
      return `⚠️ devintern attempted to resolve this branch's merge conflicts with \`${baseRef}\` but could not finish safely (${detail}). The merge was aborted; manual resolution needed.`;
    case "push-failed":
      return `⚠️ devintern resolved this branch's merge conflicts with \`${baseRef}\` but could not publish the merge to this PR (${detail}). No changes landed on the PR; manual action needed.`;
    case "landed-but-unconfirmed":
      return `⚠️ devintern pushed a merge of \`${baseRef}\` into this branch, but ${providerLabel} still reports a problem with the change request (${detail}). The merge commit is on the branch — please re-run conflict resolution or check its state manually.`;
    case "base-churn":
      return `⚠️ devintern merged \`${baseRef}\` into this branch, but \`${baseRef}\` kept advancing while it worked (${detail}). The latest merge commit is on the branch; it will be retried automatically, or re-run conflict resolution.`;
  }
}

/**
 * Upper bound for raw error text embedded in a public PR comment; long
 * subprocess/agent dumps belong in the local log, not on the PR.
 */
const MAX_PUBLIC_COMMENT_DETAIL_LENGTH = 300;

/**
 * Make raw subprocess/API error text safe to post publicly. Git errors echo
 * remote URLs (which can carry embedded credentials) and worktree/fetch
 * failures expose absolute local filesystem paths; neither belongs on a PR
 * that anyone can read. Callers keep the unsanitized original local-only
 * (console.error / result message).
 */
export function sanitizeErrorForPublicComment(detail: string): string {
  // The lookbehinds anchor each match to the start of its run so a long run
  // without a match is scanned once, not from every offset.
  let sanitized = detail
    // URL credentials: https://user:token@host → https://***@host.
    .replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^@\s/?]*@/gi, (match) => {
      const schemeEnd = match.indexOf(":");
      return `${match.slice(0, schemeEnd)}://***@`;
    })
    // Bare credential pairs: user:token@host → user:***@host.
    .replace(/(?<![^\s:@/'"])([^\s:@/'"]+):([^\s:@/'"]{1,1024})@/g, "$1:***@");
  // Shared credential shapes (tokens, Bearer, PEM blocks, KEY=value secrets).
  sanitized = redactText(sanitized)
    // Absolute local paths (POSIX and drive-letter form), keeping the delimiter.
    .replace(/(^|[\s"'=([])((?:\/|\w:\\)[\w@.+-]*(?:[/\\][\w@.+-]+)+)/g, "$1[path]")
    .replace(/\s+/g, " ")
    .trim();
  if (sanitized.length > MAX_PUBLIC_COMMENT_DETAIL_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_PUBLIC_COMMENT_DETAIL_LENGTH)}…`;
  }
  return sanitized;
}

/**
 * Sub-outcome of the post-push verification fetch.
 * - `clear`: GitHub reports the PR head at the pushed commit and mergeable.
 * - `unverified`: GitHub kept recomputing (or the API failed); best-effort.
 * - `head-moved`: the PR head does not carry the pushed merge commit.
 * - `dirty`: GitHub still reports conflicts after the whole window.
 */
type PushVerification =
  | { status: "clear" }
  | { status: "unverified"; reason: string }
  | { status: "head-moved"; headSha: string }
  | { status: "dirty" };

/**
 * Re-fetch the PR after pushing until GitHub confirms the merge landed and
 * recomputed mergeability. A definitive healthy answer ends the window
 * early; any other verdict (unknown, stale-looking conflict, head not yet
 * updated, API error) is remembered and given the rest of the window to
 * settle — GitHub recomputes asynchronously, so reacting to the first
 * non-clear answer would produce false alarms.
 */
async function verifyPushLandedOnPr(params: {
  fetchPr: () => Promise<ChangeRequestInfo>;
  pushedSha: string;
  attempts: number;
  delayMs: number;
}): Promise<PushVerification> {
  const attempts = Math.max(1, params.attempts);
  let pending: PushVerification | null = null;
  for (let i = 0; i < attempts; i++) {
    if (i > 0 && params.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, params.delayMs));
    }
    let pr: ChangeRequestInfo;
    try {
      pr = await params.fetchPr();
    } catch (error) {
      // Rate limits and hiccups must not turn a landed fix into a failure.
      pending = { status: "unverified", reason: (error as Error).message };
      continue;
    }
    if (pr.head?.sha !== params.pushedSha) {
      pending = { status: "head-moved", headSha: pr.head?.sha ?? "" };
      continue;
    }
    const state = pr.mergeability;
    // Providers compute mergeability asynchronously after a push.
    if (state === "checking" || state === "unknown") {
      pending = { status: "unverified", reason: "mergeability stayed unknown" };
      continue;
    }
    if (state === "conflicts") {
      // Could be a stale computation or a base that moved again mid-run;
      // let the window decide rather than the first answer.
      pending = { status: "dirty" };
      continue;
    }
    return { status: "clear" };
  }
  return pending ?? { status: "unverified", reason: "verification window exhausted" };
}

/**
 * Classify a rejected push as worth another merge+push cycle. Divergence
 * markers mirror the non-fast-forward handling in `Utils.pushCurrentBranch`.
 */
function isTransientPushRejection(message: string): boolean {
  return (
    message.includes("non-fast-forward") ||
    message.includes("fetch first") ||
    message.includes("Updates were rejected") ||
    message.includes("[rejected]") ||
    message.includes("stale info") ||
    message.includes("branch diverged from remote")
  );
}

type AgentRunner = NonNullable<ResolveConflictsOptions["agentRunner"]>;
type PushResult = Awaited<ReturnType<typeof Utils.pushCurrentBranch>>;

/** Result of merging the base into the PR branch within one attempt. */
type MergeAttempt =
  | { kind: "ok"; outcome: "clean" | "resolved" }
  | { kind: "skipped"; message: string }
  | { kind: "aborted"; message: string };

/** Hook output as plain text: hook runners (lefthook, turbo) colorize it. */
function hookOutput(error: string | undefined): string {
  return stripAnsi(error ?? "").trim();
}

/**
 * Hand a `git rerere`-replayed merge whose commit failed the pre-commit hook
 * to the agent, then make sure the merge ends up committed with nothing left
 * unmerged. Aborts the merge on any failure.
 */
async function finishReplayedMergeWithAgent(params: {
  workDir: string;
  baseRef: string;
  branch: string;
  verbose: boolean;
  agentRunner: AgentRunner;
  hookError: string | undefined;
}): Promise<MergeAttempt> {
  const hookError = hookOutput(params.hookError);
  console.log(
    `⚠️  Commit hooks rejected the replayed resolution of origin/${params.baseRef}; handing to the agent`,
  );
  let agentResult: { success: boolean; output: string };
  try {
    agentResult = await params.agentRunner(
      buildReplayedResolutionFixPrompt({
        baseRef: params.baseRef,
        branch: params.branch,
        hookError,
      }),
      params.workDir,
      params.verbose,
    );
  } catch (error) {
    await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
    throw error;
  }

  // Trust the tree, not the agent's word.
  const unmerged = await Utils.executeGitCommand(["diff", "--name-only", "--diff-filter=U"], {
    cwd: params.workDir,
  });
  if (!agentResult.success || unmerged.output.trim() !== "") {
    await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
    return {
      kind: "aborted",
      message: !agentResult.success
        ? "agent run failed after commit hooks rejected the replayed merge resolution; merge aborted"
        : "agent left unresolved conflicts; merge aborted",
    };
  }

  const mergeHead = await Utils.executeGitCommand(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
    cwd: params.workDir,
  });
  if (mergeHead.success) {
    // The agent fixed the tree but did not commit; finish the merge.
    const staged = stageWorkTreeChanges(params.workDir);
    if (!staged.success) {
      await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
      return { kind: "aborted", message: `staging failed: ${staged.error}` };
    }
    const commit = await Utils.executeGitCommand(["commit", "--no-edit"], {
      cwd: params.workDir,
    });
    if (!commit.success) {
      await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
      return { kind: "aborted", message: `merge commit failed: ${hookOutput(commit.error)}` };
    }
  }
  return { kind: "ok", outcome: "resolved" };
}

/**
 * Dependency manifests/lockfiles whose content differs between `fromRev` and
 * the working tree (index included). `null` when git cannot tell, which
 * callers treat as "changed" so a broken diff never skips a needed install.
 */
async function changedDependencyFiles(workDir: string, fromRev: string): Promise<string[] | null> {
  const diff = await Utils.executeGitCommand(["diff", "--name-only", fromRev], { cwd: workDir });
  if (!diff.success) return null;
  return diff.output
    .split("\n")
    .map((line) => line.trim())
    .filter((path) => path !== "" && isDependencyFile(path));
}

/**
 * Blob ids of `paths` as currently staged (stage 0). Taken right before the
 * conflict agent runs so the worker can tell afterwards whether the agent's
 * resolution changed dependency files the pre-agent install already covered.
 */
async function stagedBlobIds(workDir: string, paths: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  if (paths.length === 0) return ids;
  const listed = await Utils.executeGitCommand(["ls-files", "-s", "--", ...paths], {
    cwd: workDir,
  });
  for (const line of listed.output.split("\n")) {
    // "<mode> <sha> <stage>\t<path>"
    const match = /^\d+ ([0-9a-f]+) 0\t(.+)$/.exec(line.trim());
    if (match) ids.set(match[2], match[1]);
  }
  return ids;
}

/** Blob ids of `paths` in the HEAD commit. */
async function headBlobIds(workDir: string, paths: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  if (paths.length === 0) return ids;
  const listed = await Utils.executeGitCommand(["ls-tree", "-r", "HEAD", "--", ...paths], {
    cwd: workDir,
  });
  for (const line of listed.output.split("\n")) {
    // "<mode> blob <sha>\t<path>"
    const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line.trim());
    if (match) ids.set(match[2], match[1]);
  }
  return ids;
}

/**
 * Reinstall dependencies after the base merge changed manifests/lockfiles,
 * reusing worktree preparation (hook isolation, submodules, install) so this
 * cannot drift from the initial install. Installers can rewrite tracked
 * files (e.g. `bun install` normalizing `bun.lock`); those rewrites are
 * restored from the index so the merge stays exactly what git produced.
 * Paths in `keep` (still-conflicted files the agent has yet to resolve) are
 * never touched.
 *
 * When `fatal` is set (the initial preparation install succeeded), a failure
 * here aborts the sync: no hook or agent may run against tooling older than
 * the merged lockfile. When the initial install had already failed (e.g. the
 * package manager is not on the worker's PATH), the sync never had installed
 * tooling to drift from, so a failure only warns, matching the non-fatal
 * contract of `prepareWorktreeForAgent`.
 */
async function reinstallMergedDependencies(params: {
  workDir: string;
  verbose: boolean;
  changed: string[] | null;
  fatal: boolean;
  keep?: string[];
}): Promise<{ success: true } | { success: false; error: string }> {
  const summary =
    params.changed === null
      ? "could not diff dependency files"
      : params.changed.slice(0, 5).join(", ") + (params.changed.length > 5 ? ", …" : "");
  console.log(`📦 Base merge changed dependency files (${summary}); reinstalling dependencies`);
  const install = await Utils.prepareWorktreeForAgent(params.workDir, {
    verbose: params.verbose,
  });
  if (!install.success) {
    const error = install.error ?? "unknown install error";
    if (params.fatal) return { success: false, error };
    console.warn(
      `⚠️  Reinstall after the base merge failed, but the initial dependency install had already failed; continuing: ${error}`,
    );
  }
  const dirty = await Utils.executeGitCommand(["diff", "--name-only"], { cwd: params.workDir });
  const keep = new Set(params.keep ?? []);
  const rewritten = dirty.output
    .split("\n")
    .map((line) => line.trim())
    .filter((path) => path !== "" && !keep.has(path));
  if (rewritten.length > 0) {
    await Utils.executeGitCommand(["checkout", "--", ...rewritten], { cwd: params.workDir });
  }
  return { success: true };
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
async function attemptMerge(params: {
  workDir: string;
  baseRef: string;
  branch: string;
  verbose: boolean;
  agentRunner: AgentRunner;
  installFatal: boolean;
}): Promise<MergeAttempt> {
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
  // Without a pre-merge revision the diff cannot be scoped; fall back to
  // treating dependency files as changed (reinstalling is the safe side).
  const preMergeHead = preMerge.success ? preMerge.output.trim() : null;
  const dependencyChanges = async (): Promise<string[] | null> =>
    preMergeHead ? await changedDependencyFiles(params.workDir, preMergeHead) : null;
  const needsInstall = (changed: string[] | null): boolean =>
    changed === null || changed.length > 0;

  const mergeTarget = `origin/${params.baseRef}`;
  const merge = await Utils.executeGitCommand(["merge", mergeTarget, "--no-edit"], {
    cwd: params.workDir,
    verbose: params.verbose,
  });

  if (merge.success) {
    // Includes the already-up-to-date case: nothing to push, nothing to say.
    const work = hasUncommittedWork(params.workDir);
    const ahead = await Utils.executeGitCommand(
      ["rev-list", "--count", `origin/${params.branch}..HEAD`],
      { cwd: params.workDir },
    );
    if (work.success && !work.dirty && ahead.output.trim() === "0") {
      return { kind: "skipped", message: "already up to date with base" };
    }
    console.log(`✅ origin/${params.baseRef} merged cleanly`);
    const changed = await dependencyChanges();
    if (needsInstall(changed)) {
      const install = await reinstallMergedDependencies({
        workDir: params.workDir,
        verbose: params.verbose,
        changed,
        fatal: params.installFatal,
      });
      if (!install.success) {
        return {
          kind: "aborted",
          message: `dependency install after merging origin/${params.baseRef} failed: ${install.error}`,
        };
      }
    }
    return { kind: "ok", outcome: "clean" };
  }

  const conflicted = await Utils.executeGitCommand(["diff", "--name-only", "--diff-filter=U"], {
    cwd: params.workDir,
  });
  const conflictedFiles = conflicted.output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (conflictedFiles.length === 0) {
    // No unmerged paths: either the merge failed for a non-conflict reason
    // (e.g. dirty tree) or `git rerere` auto-staged a previously recorded
    // resolution (the merge command still exits non-zero). MERGE_HEAD
    // distinguishes the two.
    const mergeHead = await Utils.executeGitCommand(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
      cwd: params.workDir,
    });
    if (!mergeHead.success) {
      await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
      return { kind: "aborted", message: `merge failed: ${merge.error}` };
    }
    console.log(`♻️  Conflicts auto-resolved from a previous identical merge; committing`);
    const staged = stageWorkTreeChanges(params.workDir);
    if (!staged.success) {
      await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
      return { kind: "aborted", message: `staging failed: ${staged.error}` };
    }
    // The commit below runs pre-commit hooks: install the merged lockfile first.
    const changed = await dependencyChanges();
    if (needsInstall(changed)) {
      const install = await reinstallMergedDependencies({
        workDir: params.workDir,
        verbose: params.verbose,
        changed,
        fatal: params.installFatal,
      });
      if (!install.success) {
        await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
        return {
          kind: "aborted",
          message: `dependency install after merging origin/${params.baseRef} failed: ${install.error}`,
        };
      }
    }
    const commit = await Utils.executeGitCommand(["commit", "--no-edit"], {
      cwd: params.workDir,
    });
    if (!commit.success) {
      // The replayed resolution failed the pre-commit hook. Aborting here
      // would loop forever: every retry replays the same recorded resolution
      // and hits the same hook failure without the agent ever seeing it.
      return await finishReplayedMergeWithAgent({
        workDir: params.workDir,
        baseRef: params.baseRef,
        branch: params.branch,
        verbose: params.verbose,
        agentRunner: params.agentRunner,
        hookError: commit.error,
      });
    }
    return { kind: "ok", outcome: "resolved" };
  }

  const conflictedDependencyFiles = conflictedFiles.filter(isDependencyFile);
  // What the worker installed for, as staged blob ids; `null` = nothing
  // installed since worktree preparation (pre-merge dependencies).
  let installedFor: Map<string, string> | null = null;
  if (conflictedDependencyFiles.length === 0) {
    // The merged manifests/lockfiles are already resolved in the index, so
    // install them now: the agent and its commit hooks then run with the
    // merged toolchain. Conflicted files are left untouched for the agent.
    const changed = await dependencyChanges();
    if (needsInstall(changed)) {
      const install = await reinstallMergedDependencies({
        workDir: params.workDir,
        verbose: params.verbose,
        changed,
        fatal: params.installFatal,
        keep: conflictedFiles,
      });
      if (!install.success) {
        await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
        return {
          kind: "aborted",
          message: `dependency install after merging origin/${params.baseRef} failed: ${install.error}`,
        };
      }
      installedFor = await stagedBlobIds(params.workDir, changed ?? []);
    }
  }

  console.log(`⚔️  ${conflictedFiles.length} conflicted file(s); handing to the agent`);
  let agentResult: { success: boolean; output: string };
  try {
    agentResult = await params.agentRunner(
      buildConflictPrompt({
        baseRef: params.baseRef,
        branch: params.branch,
        conflictedFiles,
        conflictedDependencyFiles,
      }),
      params.workDir,
      params.verbose,
    );
  } catch (error) {
    await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
    throw error;
  }

  // Trust the tree, not the agent's word: nothing may be left unmerged.
  const unmerged = await Utils.executeGitCommand(["diff", "--name-only", "--diff-filter=U"], {
    cwd: params.workDir,
  });
  const stillConflicted = unmerged.output.trim() !== "";
  const mergeHead = await Utils.executeGitCommand(["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
    cwd: params.workDir,
  });

  if (!agentResult.success || stillConflicted) {
    await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
    return {
      kind: "aborted",
      message: !agentResult.success
        ? "agent run failed; merge aborted"
        : "agent left unresolved conflicts; merge aborted",
    };
  }

  // Whether the installed dependencies differ from `changes` as recorded in
  // `blobIds` (the index before the worker's commit, HEAD after it).
  // Compare against what was installed, not only against the pre-merge HEAD:
  // an agent that reverts a merged lockfile to the branch's version drops it
  // from the diff while the merged toolchain is still installed.
  const installIsStale = async (
    changes: string[] | null,
    blobIds: (workDir: string, paths: string[]) => Promise<Map<string, string>>,
  ): Promise<boolean> => {
    if (!installedFor || !changes) return needsInstall(changes);
    const installed = installedFor;
    const paths = [...new Set([...installed.keys(), ...changes])];
    const current = await blobIds(params.workDir, paths);
    return paths.some((path) => current.get(path) !== installed.get(path));
  };

  if (mergeHead.success) {
    // Agent resolved but did not commit; finish the merge. The commit below
    // runs pre-commit hooks, so install the resolved dependencies first (the
    // agent may have skipped the install the prompt asked for).
    const staged = stageWorkTreeChanges(params.workDir);
    if (!staged.success) {
      await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
      return { kind: "aborted", message: `staging failed: ${staged.error}` };
    }
    const resolvedChanges = await dependencyChanges();
    if (await installIsStale(resolvedChanges, stagedBlobIds)) {
      const install = await reinstallMergedDependencies({
        workDir: params.workDir,
        verbose: params.verbose,
        changed: resolvedChanges,
        fatal: params.installFatal,
      });
      if (!install.success) {
        await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
        return {
          kind: "aborted",
          message: `dependency install after resolving the merge with origin/${params.baseRef} failed: ${install.error}`,
        };
      }
      if (resolvedChanges) {
        installedFor = await stagedBlobIds(params.workDir, resolvedChanges);
      }
    }
    const commit = await Utils.executeGitCommand(["commit", "--no-edit"], {
      cwd: params.workDir,
    });
    if (!commit.success) {
      await Utils.executeGitCommand(["merge", "--abort"], { cwd: params.workDir });
      return { kind: "aborted", message: `merge commit failed: ${hookOutput(commit.error)}` };
    }
  }

  // The merge is committed. Before push (pre-push hook, hook-fix agent),
  // make sure the installed dependencies match the committed ones: either
  // nothing was installed yet (a dependency file was conflicted) or the
  // agent's resolution changed a dependency file after the pre-agent install.
  // Pre-commit hooks that rewrote a lockfile also show up here.
  const committedChanges = await dependencyChanges();
  if (await installIsStale(committedChanges, headBlobIds)) {
    const install = await reinstallMergedDependencies({
      workDir: params.workDir,
      verbose: params.verbose,
      changed: committedChanges,
      fatal: params.installFatal,
    });
    if (!install.success) {
      return {
        kind: "aborted",
        message: `dependency install after resolving the merge with origin/${params.baseRef} failed: ${install.error}`,
      };
    }
  }
  return { kind: "ok", outcome: "resolved" };
}

/**
 * Push the merge commit, retrying through fixable pre-push hook failures.
 * Returns the final push result; a concurrent branch move stops the loop so the
 * caller's race handling stays authoritative.
 */
async function pushWithHookFixLoop(params: {
  workDir: string;
  branch: string;
  leaseSha: string | undefined;
  verbose: boolean;
  agentRunner: AgentRunner;
  pushOnce: () => Promise<PushResult>;
}): Promise<PushResult> {
  let push = await params.pushOnce();
  let hookFixAttempt = 0;

  while (!push.success && push.hookError && hookFixAttempt < MAX_HOOK_FIX_ATTEMPTS) {
    if (params.leaseSha) {
      const refreshed = await Utils.executeGitCommand(
        ["fetch", "origin", `+refs/heads/${params.branch}:refs/remotes/origin/${params.branch}`],
        { cwd: params.workDir, verbose: params.verbose },
      );
      const moved = refreshed.success
        ? await Utils.executeGitCommand(["rev-parse", `origin/${params.branch}`], {
            cwd: params.workDir,
          })
        : null;
      const newTip = moved?.success ? moved.output.trim() : null;
      if (newTip && newTip !== params.leaseSha) {
        break; // the post-push handling below defers or retries on races
      }
    }
    hookFixAttempt++;
    console.log(
      `⚠️  Pre-push hook failed (attempt ${hookFixAttempt}/${MAX_HOOK_FIX_ATTEMPTS}); handing to the agent`,
    );
    let fixResult: { success: boolean; output: string };
    try {
      fixResult = await params.agentRunner(
        buildHookFixPrompt({ branch: params.branch, hookError: push.hookError }),
        params.workDir,
        params.verbose,
      );
    } catch (error) {
      if (error instanceof Error && error.name === "UsageLimitError") {
        throw error;
      }
      fixResult = { success: false, output: (error as Error).message };
    }
    // Trust the tree, not the agent's word: fold any leftover changes into
    // the merge commit so the retry pushes a complete tree.
    const amended = await amendHookFixIntoMergeCommit(params.workDir);
    if (!fixResult.success && !amended) {
      console.warn("⚠️  Hook-fix agent run failed; retrying the push anyway");
    }
    push = await params.pushOnce();
  }

  return push;
}

type PushFailureResolution =
  | { action: "retry"; newLeaseSha?: string }
  | { action: "defer"; message: string }
  | { action: "fail"; failureKind: FailureKind; message: string };

/**
 * Decide how to react to a rejected push: retry on forward branch movement,
 * wait on a race, or fail. The caller owns `failWith` and lease reassignment.
 */
async function resolvePushFailure(params: {
  push: PushResult;
  workDir: string;
  branch: string;
  leaseSha: string | undefined;
  attempt: number;
}): Promise<PushFailureResolution> {
  if (params.leaseSha) {
    const refreshed = await Utils.executeGitCommand(
      ["fetch", "origin", `+refs/heads/${params.branch}:refs/remotes/origin/${params.branch}`],
      { cwd: params.workDir, verbose: false },
    );
    const moved = refreshed.success
      ? await Utils.executeGitCommand(["rev-parse", `origin/${params.branch}`], {
          cwd: params.workDir,
        })
      : null;
    const newTip = moved?.success ? moved.output.trim() : null;
    if (newTip && newTip !== params.leaseSha) {
      // Only incorporate forward movement: building on top of a human's
      // new commits keeps the eventual push a fast-forward. Anything else
      // (rollback, history rewrite) is left alone for a fresh attempt.
      const forward = await Utils.executeGitCommand(
        ["merge-base", "--is-ancestor", params.leaseSha, newTip],
        { cwd: params.workDir },
      );
      if (forward.success && params.attempt < MAX_SYNC_ATTEMPTS) {
        console.log(
          `🔁 Branch moved forward during resolution (${params.leaseSha.slice(0, 7)} → ${newTip.slice(0, 7)}); retrying on top of it`,
        );
        return { action: "retry", newLeaseSha: newTip };
      }
      console.warn(`⚠️  Leaving the branch alone after concurrent movement during push`);
      return { action: "defer", message: "PR head changed during push" };
    }
  } else if (
    params.attempt < MAX_SYNC_ATTEMPTS &&
    isTransientPushRejection(`${params.push.message} ${params.push.hookError ?? ""}`)
  ) {
    console.log(
      `🔁 Push rejected transiently (${params.push.message}); refreshing and retrying the merge`,
    );
    return { action: "retry" };
  }
  return {
    action: "fail",
    failureKind: "push-failed",
    message: `push rejected: ${params.push.message}`,
  };
}

type PostPushResolution =
  | { kind: "ok"; message: string }
  /** The provider still reports conflicts after the pushed merge at `pushedSha`. */
  | { kind: "dirty"; message: string; pushedSha: string }
  | { kind: "fail"; failureKind: FailureKind; message: string };

/** Verify the provider sees the pushed merge, then post the outcome comment. */
async function finalizePushedMerge(params: {
  workDir: string;
  baseRef: string;
  outcome: "clean" | "resolved";
  changeLabel: string;
  providerName: string;
  fetchPr: () => Promise<ChangeRequestInfo>;
  verifyAttempts?: number;
  verifyDelayMs?: number;
  noComment: boolean;
  postComment: (body: string) => Promise<void>;
}): Promise<PostPushResolution> {
  const pushedRev = await Utils.executeGitCommand(["rev-parse", "HEAD"], { cwd: params.workDir });
  const pushedSha = pushedRev.success ? pushedRev.output.trim() : "";
  // The push was accepted; if the local read of what was pushed fails, skip
  // verification rather than compare against a sentinel — an empty SHA
  // would deterministically report `head-moved` and post a false "the merge
  // commit is missing" alarm on the PR.
  const verification: PushVerification = pushedSha
    ? await verifyPushLandedOnPr({
        fetchPr: params.fetchPr,
        pushedSha,
        attempts: params.verifyAttempts ?? DEFAULT_VERIFY_ATTEMPTS,
        delayMs: params.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS,
      })
    : {
        status: "unverified",
        reason: `could not read pushed SHA (${pushedRev.error || "empty rev-parse output"})`,
      };

  if (verification.status === "head-moved") {
    return {
      kind: "fail",
      failureKind: "landed-but-unconfirmed",
      message: `the ${params.changeLabel} head does not include the pushed merge commit (${params.providerName} reports ${verification.headSha.slice(0, 7) || "no head"})`,
    };
  }
  if (verification.status === "dirty") {
    return {
      kind: "dirty",
      pushedSha,
      message: `${params.providerName} still reports merge conflicts after the push (the base likely advanced again); re-run resolve-conflicts`,
    };
  }
  if (verification.status === "unverified") {
    console.warn(
      `⚠️  Could not confirm ${params.changeLabel} state after push (${verification.reason}); the remote accepted the merge commit.`,
    );
  }
  if (!params.noComment) {
    await postOutcomeComment(
      params.postComment,
      successCommentBody(params.outcome, params.baseRef),
    );
  }
  const baseMessage =
    params.outcome === "clean"
      ? `caught up with ${params.baseRef} (clean merge)`
      : `conflicts with ${params.baseRef} resolved and pushed`;
  const verifiedNote =
    verification.status === "clear"
      ? `; verified conflict-free on the ${params.changeLabel}`
      : `; ${params.providerName} has not confirmed mergeability yet`;
  console.log(`✅ ${baseMessage}${verifiedNote}`);
  return { kind: "ok", message: `${baseMessage}${verifiedNote}` };
}

/**
 * Catch one PR branch up with its base, resolving conflicts with the agent
 * when needed.
 *
 * @param prUrl - GitHub PR or configured GitLab MR URL
 * @param options - Push/comment suppression and injected agent runner
 */
export async function resolveConflictsOnPr(
  prUrl: string,
  options: ResolveConflictsOptions = {},
): Promise<ResolveConflictsResult> {
  const { verbose = false, noPush = false, noComment = false, cwd } = options;
  const agentRunner = options.agentRunner ?? runAgent;

  const identity = parseChangeRequestUrl(prUrl, {
    gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
  });
  if (!identity || identity.provider === "bitbucket") {
    throw new Error(`Not a supported pull-request or merge-request URL: ${prUrl}`);
  }
  const provider = identity.provider;
  const prNumber = identity.number;
  const changeLabel = identity.provider === "gitlab" ? "MR" : "PR";
  console.log(
    `🔀 Resolving merge conflicts on ${identity.projectPath}${identity.provider === "gitlab" ? "!" : "#"}${prNumber}`,
  );

  const adapter = createConflictChangeAdapter(identity, options);
  const { postComment, fetchChange: fetchPrNow } = adapter;

  let baseRef = "";

  if (provider === "gitlab" && !options.fetchPr) {
    await assertCurrentGitLabOrigin(identity, { cwd });
  }

  async function failWith(kind: FailureKind, message: string): Promise<ResolveConflictsResult> {
    console.error(`❌ ${message}`);
    if (!noComment) {
      // Raw errors can carry credentials and local paths; only the sanitized
      // form is posted where the public can read it.
      await postOutcomeComment(
        postComment,
        failureCommentBody(
          kind,
          baseRef,
          sanitizeErrorForPublicComment(message),
          provider === "gitlab" ? "GitLab" : "GitHub",
        ),
      );
    }
    return { outcome: "failed", message, failureKind: kind };
  }

  const pr = await fetchPrNow();

  if (pr.state !== "open") {
    return { outcome: "skipped", message: `${changeLabel} is ${pr.state}` };
  }
  if (options.expectedHeadSha && pr.head.sha !== options.expectedHeadSha) {
    return { outcome: "deferred", message: `${changeLabel} head changed before execution` };
  }
  if (options.expectedBaseSha && pr.base.sha !== options.expectedBaseSha) {
    return { outcome: "deferred", message: `${changeLabel} base changed before execution` };
  }
  const baseRepo = identity.projectPath;
  if (pr.head.repo && pr.head.repo.full_name !== baseRepo) {
    return {
      outcome: "skipped",
      message: `fork PR (${pr.head.repo.full_name}); conflicts must be resolved by the author`,
    };
  }

  const branch = pr.head.ref;
  baseRef = pr.base.ref;

  // The lease guards each push atomically. It starts as the caller's
  // expectation (the SHA eligibility was validated against) and is re-anchored
  // whenever a retry observes the branch moved forward — so retries stay
  // fast-forward pushes on top of whatever is actually published.
  let leaseSha = options.expectedHeadSha;

  // The worktree is prepared per attempt inside the loop below; tracking it
  // here lets the finally block remove it on every exit path, so a one-shot
  // `resolve-conflicts` run does not leave its worktree behind in /tmp.
  let workDir: string | undefined;

  const runAttempts = async (): Promise<ResolveConflictsResult> => {
    let baseRound = 1;
    let attempt = 0;
    while (attempt < MAX_SYNC_ATTEMPTS) {
      attempt++;
      if (attempt > 1) {
        console.log(`🔁 Retry ${attempt - 1}/${MAX_SYNC_ATTEMPTS - 1}: rebuilding the merge`);
      }

      const worktree = await prepareAttemptWorktree(branch, { verbose, cwd }, failWith);
      if ("result" in worktree) return worktree.result;
      workDir = worktree.path;
      // Installed here rather than inside `prepareReviewWorktree` so the
      // result is known: a post-merge reinstall failure is only fatal when
      // this baseline install worked.
      const baselineInstall = await Utils.prepareWorktreeForAgent(workDir, { verbose });

      if (leaseSha) {
        const preparedHead = await Utils.executeGitCommand(["rev-parse", "HEAD"], {
          cwd: workDir,
        });
        if (!preparedHead.success || preparedHead.output.trim() !== leaseSha) {
          return { outcome: "deferred", message: "PR head changed during worktree preparation" };
        }
      }

      await adapter.configureCommitAuthor(workDir);

      // A merge needs the common ancestor. Repos can be shallow from CI-style
      // checkouts or from older devintern versions whose review fetch used
      // --depth=1 (which shallows the whole repo); unshallow before merging.
      await unshallowIfNeeded(workDir, verbose);
      const baseFetch = await Utils.fetchRemoteBranch(baseRef, { cwd: workDir, verbose });
      if (!baseFetch.success) {
        return await failWith("setup", `base fetch failed: ${baseFetch.error}`);
      }
      // GitHub's PR API can report a stale `base.sha` long after the branch
      // advanced (it only updates when GitHub recomputes the PR). Deferring on a
      // mismatch would retry forever against a deterministic mismatch, so the
      // freshly fetched ref is the source of truth for what to merge.
      const mergedBaseSha = await readBaseTip(workDir, baseRef);
      noteReportedBaseMismatch(identity.provider, baseRef, options.expectedBaseSha, mergedBaseSha);

      const mergeAttempt = await attemptMerge({
        workDir,
        baseRef,
        branch,
        verbose,
        agentRunner,
        installFatal: baselineInstall.success,
      });
      if (mergeAttempt.kind === "skipped") {
        return { outcome: "skipped", message: mergeAttempt.message };
      }
      if (mergeAttempt.kind === "aborted") {
        return await failWith("aborted", mergeAttempt.message);
      }
      const outcome = mergeAttempt.outcome;

      if (noPush) {
        return { outcome, message: "merge committed (push skipped)" };
      }

      if (identity.provider === "gitlab") {
        const current = await fetchPrNow();
        if (current.state !== "open" || current.head.sha !== pr.head.sha) {
          return { outcome: "deferred", message: "MR state or head changed before push" };
        }
      }

      // Refresh the remote head immediately before pushing. The push remains
      // a regular fast-forward update: a concurrent branch move is rejected
      // and handled below, never overwritten with a force push.
      const remoteHead = await readRemoteHead(workDir, branch, verbose);
      if (!remoteHead.ok) return await failWith("push-failed", remoteHead.message);
      const remoteTip = remoteHead.sha;
      if (leaseSha && remoteTip !== leaseSha) {
        return { outcome: "deferred", message: "PR head changed before push" };
      }

      // The push helper verifies that HEAD descends from the expected remote
      // commit; Git's normal fast-forward check closes the race after that.
      // Pre-push hooks run in the ephemeral worktree and can fail for fixable
      // reasons (lint/format/types); hand those to the agent and retry. A
      // branch race is not fixable by the agent, so the loop re-checks the
      // lease first to keep the defer/retry handling below authoritative.
      const push = await pushWithHookFixLoop({
        workDir,
        branch,
        leaseSha,
        verbose,
        agentRunner,
        pushOnce: () =>
          Utils.pushCurrentBranch({
            cwd: workDir,
            expectedBranch: branch,
            expectedRemoteSha: leaseSha ?? remoteTip,
            verbose,
          }),
      });

      if (!push.success) {
        const resolution = await resolvePushFailure({ push, workDir, branch, leaseSha, attempt });
        if (resolution.action === "retry") {
          if (resolution.newLeaseSha) leaseSha = resolution.newLeaseSha;
          continue;
        }
        if (resolution.action === "defer") {
          return { outcome: "deferred", message: resolution.message };
        }
        return await failWith(resolution.failureKind, resolution.message);
      }

      // The push was accepted. Verify the provider actually sees the fix before
      // declaring success: re-fetch the PR until the head carries the pushed
      // commit and mergeability has been recomputed (bounded window).
      const finalized = await finalizePushedMerge({
        workDir,
        baseRef,
        outcome,
        changeLabel,
        providerName: identity.provider === "gitlab" ? "GitLab" : "GitHub",
        fetchPr: fetchPrNow,
        verifyAttempts: options.verifyAttempts,
        verifyDelayMs: options.verifyDelayMs,
        noComment,
        postComment,
      });
      if (finalized.kind === "dirty") {
        const churn = await decideBaseChurn({
          workDir,
          baseRef,
          mergedBaseSha,
          round: baseRound,
          maxRounds: MAX_BASE_ROUNDS,
          verbose,
          dirtyMessage: finalized.message,
        });
        if (churn.action === "fail") return await failWith(churn.failureKind, churn.message);
        leaseSha = finalized.pushedSha;
        baseRound++;
        attempt = 0;
        continue;
      }
      if (finalized.kind === "fail") {
        return await failWith(finalized.failureKind, finalized.message);
      }
      return { outcome, message: finalized.message };
    }

    // Unreachable: every iteration returns or continues.
    return { outcome: "failed", message: "resolution attempts exhausted" };
  };

  try {
    return await runAttempts();
  } finally {
    if (workDir) {
      const removed = await Utils.removeReviewWorktree(workDir, { verbose, cwd });
      if (!removed.success) {
        console.warn(`⚠️  Failed to remove review worktree ${workDir}: ${removed.error}`);
      }
    }
  }
}

async function unshallowIfNeeded(workDir: string, verbose: boolean): Promise<void> {
  const shallow = await Utils.executeGitCommand(["rev-parse", "--is-shallow-repository"], {
    cwd: workDir,
  });
  if (shallow.output.trim() === "true") {
    await Utils.executeGitCommand(["fetch", "--unshallow", "origin"], { cwd: workDir, verbose });
  }
}

/** Refresh and read `origin/<branch>` right before pushing. */
async function readRemoteHead(
  workDir: string,
  branch: string,
  verbose: boolean,
): Promise<{ ok: true; sha: string } | { ok: false; message: string }> {
  const headFetch = await Utils.executeGitCommand(
    ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { cwd: workDir, verbose },
  );
  if (!headFetch.success) {
    return { ok: false, message: `head fetch before push failed: ${headFetch.error}` };
  }
  const remoteHead = await Utils.executeGitCommand(["rev-parse", `origin/${branch}`], {
    cwd: workDir,
  });
  if (!remoteHead.success) {
    return { ok: false, message: `could not read remote head: ${remoteHead.error}` };
  }
  return { ok: true, sha: remoteHead.output.trim() };
}

/** Log when the provider's reported base SHA lags the freshly fetched tip. */
function noteReportedBaseMismatch(
  provider: string,
  baseRef: string,
  reportedSha: string | undefined,
  tipSha: string | null,
): void {
  if (!reportedSha || !tipSha || tipSha === reportedSha) return;
  console.log(
    `ℹ️  ${provider === "gitlab" ? "GitLab" : "GitHub"} reports base ${baseRef} at ${reportedSha.slice(0, 7)} but ` +
      `origin/${baseRef} is at ${tipSha.slice(0, 7)}; syncing to the actual tip`,
  );
}

function successCommentBody(outcome: "clean" | "resolved", baseRef: string): string {
  return outcome === "clean"
    ? `🔀 Merged \`${baseRef}\` into this branch (no conflicts).`
    : `🔀 This branch had merge conflicts with \`${baseRef}\`; devintern resolved them and pushed the merge. Please double-check the resolution.`;
}

/**
 * Prepare the review worktree for one sync attempt. When another job holds
 * the branch's worktree (temporary contention) the run is deferred with no
 * PR comment; any other setup error fails it through `failWith`.
 */
async function prepareAttemptWorktree(
  branch: string,
  options: { verbose: boolean; cwd?: string },
  failWith: (kind: FailureKind, message: string) => Promise<ResolveConflictsResult>,
): Promise<{ path: string } | { result: ResolveConflictsResult }> {
  const worktree = await Utils.prepareReviewWorktree(branch, {
    ...options,
    installDependencies: false,
  });
  if (worktree.success && worktree.path) return { path: worktree.path };
  if (worktree.inUse) {
    return { result: { outcome: "deferred", message: `worktree busy: ${worktree.error}` } };
  }
  return { result: await failWith("setup", `worktree preparation failed: ${worktree.error}`) };
}

async function postOutcomeComment(
  post: (body: string) => Promise<void>,
  body: string,
): Promise<void> {
  try {
    await post(body);
  } catch (error) {
    console.warn(`⚠️  Failed to post conflict-resolution comment: ${(error as Error).message}`);
  }
}
