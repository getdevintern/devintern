/**
 * Gate 2 of auto-merge: the merge-safety agent review. Resolves the review
 * rules, decides whether the diff is inlined in the prompt or inspected from
 * the checkout, runs the agent in a review worktree, and maps its verdict to
 * a decision. Only an explicit "safe" verdict lets the PR merge.
 */

import type { PullRequestFile, PullRequestInfo } from "../code-host/github/reviews-types";
import { Utils } from "../utils";
import { runAgent } from "./address";
import { leaveOpen, stop } from "./auto-merge-decision";
import type { GateContext, MergeDecision, StopDecision } from "./auto-merge-decision";
import type { AutoMergeOptions, AutoMergePolicy, PullRequestRefs } from "./auto-merge-types";
import type { CiReady } from "./ci-checks";
import { DEFAULT_MERGE_SAFETY_POLICY, parseMergeSafetyVerdict } from "./merge-gate";
import type { MergeSafetyPolicy } from "./merge-gate";
import { buildMergeSafetyPrompt } from "./merge-safety-prompt";
import { loadMergeSafetyRules, mergeSafetyPolicyLabel } from "./merge-safety-rules";
import { operatorTaskFor } from "./task-provenance";

/**
 * Inline-vs-checkout threshold: diffs above it are not inlined in the
 * prompt, and the agent inspects them with `git diff` in the review
 * checkout instead (up to {@link MAX_CHECKOUT_REVIEW_DIFF_CHARS}).
 */
export const MAX_REVIEW_DIFF_CHARS = 150_000;

/**
 * Hard ceiling for a checkout review: diffs above it always stay open for a
 * human. Nothing in code verifies the agent paged the whole diff, so this
 * keeps the review near what one agent context can hold (~100k tokens)
 * instead of relying on the harness to keep hundreds of thousands of tokens
 * of output, and bounds the cost of one review.
 */
export const MAX_CHECKOUT_REVIEW_DIFF_CHARS = 400_000;

/** Upper bound for one base-commit fetch into the review checkout. */
const FETCH_TIMEOUT_MS = 120_000;

/** A full, lowercase SHA-1 commit id. */
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/**
 * A changed path a checkout review accepts: an allowlist of characters that
 * are inert in an unquoted POSIX shell word, with no path segment starting
 * with `-` (which a command could read as an option). Any other path leaves
 * the PR open, so a crafted filename cannot become shell syntax even if the
 * agent strays from the paging commands and types it, quoted or not.
 */
const SHELL_SAFE_PATH = /^(?!-)(?!.*\/-)[A-Za-z0-9._\/@+=,:-]+$/;

/** Transcript label for the merge-safety agent (distinct from review replies). */
export const MERGE_SAFETY_REVIEW_LOG_LABEL = "merge-safety-review";

/** Changed paths of a PR that needs the agent review. */
export interface PathsToReview {
  /** Every changed file of the PR. */
  files: PullRequestFile[];
  /** Paths outside the safe globs that match no review glob. */
  outsideSafe: string[];
  /** Paths matching a review glob. */
  reviewMatches: string[];
}

type ReviewRules = {
  policy: MergeSafetyPolicy;
  /** Policy name shown in the status comment (`strict`, ..., `custom: rules.md`). */
  label: string;
  /** Rubric text of the `custom` policy. */
  text?: string;
};

/**
 * The rules this review applies. Custom rules are read now, not at config
 * load, so file edits apply to the next review. Unusable rules fail closed:
 * the PR stays open.
 */
function resolveReviewRules(policy: AutoMergePolicy): ReviewRules | StopDecision {
  const reviewPolicy = policy.reviewPolicy ?? DEFAULT_MERGE_SAFETY_POLICY;
  const label = mergeSafetyPolicyLabel(reviewPolicy, policy);
  if (reviewPolicy !== "custom") return { policy: reviewPolicy, label };
  const loaded = loadMergeSafetyRules(policy);
  if (loaded.ok) return { policy: reviewPolicy, label, text: loaded.text };
  const where = policy.rulesFile ? ` (${policy.rulesFile})` : "";
  return leaveOpen(`merge-safety rules unavailable: ${loaded.problem}${where}`, {
    kind: "rules-unavailable",
    policy: label,
    problem: loaded.problem,
  });
}

/** How the agent reads the diff: inlined in the prompt, or from the checkout via `refs`. */
type DiffAccess = { kind: "inline" } | { kind: "checkout"; refs: PullRequestRefs };

/**
 * Choose how the agent reads the diff. One too large to inline becomes a
 * checkout review where the agent diffs base...head itself, up to the hard
 * ceiling and only with valid commits and shell-safe paths.
 */
function resolveDiffAccess(
  diff: string,
  pr: PullRequestInfo,
  files: readonly PullRequestFile[],
): DiffAccess | StopDecision {
  if (diff.length <= MAX_REVIEW_DIFF_CHARS) return { kind: "inline" };
  if (diff.length > MAX_CHECKOUT_REVIEW_DIFF_CHARS) {
    return notEvaluable(
      `the diff is ${diff.length} characters, above the ${MAX_CHECKOUT_REVIEW_DIFF_CHARS}-character review limit`,
    );
  }
  if (!COMMIT_SHA.test(pr.base.sha) || !COMMIT_SHA.test(pr.head.sha)) {
    return notEvaluable(
      "the diff is too large to inline and GitHub did not report valid base and head commits",
    );
  }
  const unsafePath = files
    .flatMap((file) => [file.filename, file.previous_filename ?? ""])
    .find((path) => path !== "" && !SHELL_SAFE_PATH.test(path));
  if (unsafePath !== undefined) {
    return notEvaluable(
      `the diff is too large to inline and the changed path ${JSON.stringify(unsafePath)} ` +
        "is not shell-safe (only letters, digits, and . _ / @ + = , : - are allowed, " +
        "and no path segment may start with -)",
    );
  }
  return {
    kind: "checkout",
    refs: { baseRef: pr.base.ref, baseSha: pr.base.sha, headSha: pr.head.sha },
  };
}

/** Leave the PR open because the review cannot be done; the message is the comment's detail. */
function notEvaluable(detail: string): StopDecision {
  return leaveOpen(detail, { kind: "not-evaluable", detail });
}

/** Review the PR's changes with the agent and decide whether it may merge. */
export async function reviewMergeSafety(
  ctx: GateContext,
  { files, outsideSafe, reviewMatches }: PathsToReview,
  ci: CiReady,
): Promise<MergeDecision> {
  const { options, github, baseRepo, prNumber, pr } = ctx;
  const rules = resolveReviewRules(options.policy);
  if ("kind" in rules) return rules;
  const diff = await github.getDiff();
  const access = resolveDiffAccess(diff, pr, files);
  if (access.kind === "stop") return access;
  const refs = access.kind === "checkout" ? access.refs : undefined;

  const operatorTask = operatorTaskFor(baseRepo, prNumber, options.provenanceLookups);
  if (operatorTask) ctx.operatorTaskKey = operatorTask.taskKey;
  console.log(
    `🔎 ${baseRepo}#${prNumber}: ${outsideSafe.length} path(s) outside the safe paths, ` +
      `${reviewMatches.length} matching review paths; asking the agent` +
      (refs ? ` (diff of ${diff.length} characters reviewed from the checkout)` : ""),
  );
  const review = await reviewWithAgent({
    options,
    branch: pr.head.ref,
    headSha: pr.head.sha,
    refs,
    prompt: buildMergeSafetyPrompt({
      repository: baseRepo,
      prNumber,
      title: pr.title,
      reviewPaths: outsideSafe,
      alwaysReviewPaths: reviewMatches,
      diff,
      ...(refs ? { notInlined: { baseSha: refs.baseSha, headSha: refs.headSha } } : {}),
      policy: rules.policy,
      instructions: options.policy.reviewInstructions,
      rules: rules.text,
      dependenciesInstalled: options.worktree?.installsDependencies ?? false,
      ciPassed: ci.passed,
      ...(operatorTask ? { operatorTask } : {}),
    }),
  });
  return decisionFromReview(review, rules.label, reviewMatches);
}

/** Map the agent review to a decision: only an explicit "safe" verdict merges. */
function decisionFromReview(
  review: AgentReview,
  policyLabel: string,
  reviewMatches: string[],
): MergeDecision {
  if (review.kind === "base-unavailable") {
    return notEvaluable(
      `the diff is too large to inline and the base commit could not be prepared for review (${review.message})`,
    );
  }
  if (review.kind !== "verdict") return stop(review.kind, review.message, review.ran);
  if (!review.safe) {
    return leaveOpen(
      `agent review: ${review.reason}`,
      {
        kind: "agent-unsafe",
        reason: review.reason,
        policy: policyLabel,
        ...(reviewMatches.length > 0 ? { reviewPathMatches: reviewMatches } : {}),
      },
      true,
    );
  }
  return { kind: "merge", reason: review.reason, viaReview: true, reviewed: true };
}
type AgentReview =
  | { kind: "verdict"; ran: true; safe: boolean; reason: string }
  | { kind: "failed" | "waiting"; ran: boolean; message: string }
  | { kind: "base-unavailable"; ran: false; message: string };

/**
 * Make `base.baseSha` available in the review checkout and check that it
 * shares history with the head, so `git diff base...head` works. Fetches
 * the commit by SHA, then the base branch, only when it is missing. Writes
 * no refs (fetches land in `FETCH_HEAD`).
 */
export async function ensureBaseCommit(
  workDir: string,
  refs: PullRequestRefs,
  options: { verbose?: boolean } = {},
): Promise<{ success: boolean; error?: string }> {
  const git = (args: string[], timeoutMs?: number) =>
    Utils.executeGitCommand(args, { cwd: workDir, verbose: options.verbose, timeoutMs });
  const hasCommit = async () => (await git(["cat-file", "-e", `${refs.baseSha}^{commit}`])).success;
  if (!(await hasCommit())) {
    const bySha = await git(["fetch", "--no-tags", "origin", refs.baseSha], FETCH_TIMEOUT_MS);
    // The base branch name comes from the PR payload: only a well-formed,
    // non-option branch name is passed to git.
    const refOk =
      !refs.baseRef.startsWith("-") &&
      (await git(["check-ref-format", "--branch", refs.baseRef])).success;
    let fetchError = bySha.error;
    if (!bySha.success && refOk) {
      const byRef = await git(
        ["fetch", "--no-tags", "origin", `refs/heads/${refs.baseRef}`],
        FETCH_TIMEOUT_MS,
      );
      fetchError = byRef.error || fetchError;
    }
    if (!(await hasCommit())) {
      return {
        success: false,
        error: `could not fetch base commit ${refs.baseSha}${fetchError ? `: ${fetchError.trim()}` : ""}`,
      };
    }
  }
  const mergeBase = await git(["merge-base", refs.baseSha, refs.headSha]);
  if (!mergeBase.success || !COMMIT_SHA.test(mergeBase.output.trim())) {
    return {
      success: false,
      error: `no merge base between ${refs.baseSha} and ${refs.headSha}`,
    };
  }
  return { success: true };
}

async function reviewWithAgent(params: {
  options: AutoMergeOptions;
  branch: string;
  headSha: string;
  /** Set when the diff is not inlined: the base must exist in the checkout. */
  refs?: PullRequestRefs;
  prompt: string;
}): Promise<AgentReview> {
  const { options, branch, headSha, refs, prompt } = params;
  const verbose = options.verbose ?? false;
  const worktree = options.worktree ?? {
    // Read-only review of a CI-green PR: no package install needed.
    prepare: (name: string) =>
      Utils.prepareReviewWorktree(name, { verbose, cwd: options.cwd, installDependencies: false }),
    remove: async (path: string) => {
      const removed = await Utils.removeReviewWorktree(path, { verbose, cwd: options.cwd });
      if (!removed.success) {
        console.warn(`⚠️  Failed to remove review worktree ${path}: ${removed.error}`);
      }
    },
  };
  const prepared = await worktree.prepare(branch);
  if (prepared.inUse) {
    // Another job holds this branch's worktree: not ready yet, not a failure.
    return { kind: "waiting", ran: false, message: `worktree busy: ${prepared.error}` };
  }
  if (!prepared.success || !prepared.path) {
    return {
      kind: "failed",
      ran: false,
      message: `worktree preparation failed: ${prepared.error}`,
    };
  }
  const workDir = prepared.path;
  try {
    if (!options.worktree) {
      const head = await Utils.executeGitCommand(["rev-parse", "HEAD"], { cwd: workDir });
      if (!head.success || head.output.trim() !== headSha) {
        return { kind: "waiting", ran: false, message: "PR head moved while preparing the review" };
      }
    }
    if (refs) {
      const base = options.baseCommit
        ? await options.baseCommit(workDir, refs)
        : await ensureBaseCommit(workDir, refs, { verbose });
      if (!base.success) {
        return { kind: "base-unavailable", ran: false, message: base.error ?? "unknown error" };
      }
    }
    const injected = options.agentRunner;
    const run = injected
      ? await injected(prompt, workDir, verbose).then((result) => ({
          ...result,
          stdout: result.stdout ?? result.output,
        }))
      : await runAgent(prompt, workDir, verbose, {
          label: MERGE_SAFETY_REVIEW_LOG_LABEL,
          origin: "auto_merge",
          verdict: true,
        });
    if (!run.success) {
      return { kind: "failed", ran: true, message: "merge-safety agent run failed" };
    }
    // Only stdout counts: stderr may echo the prompt (and so the PR diff).
    const verdict = parseMergeSafetyVerdict(run.stdout ?? "");
    if (!verdict) {
      return { kind: "failed", ran: true, message: "merge-safety agent returned no verdict" };
    }
    return { kind: "verdict", ran: true, ...verdict };
  } finally {
    await worktree.remove(workDir);
  }
}
