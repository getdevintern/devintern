/**
 * Types for automatic PR review feedback loop
 */

export type ReviewPriority = "critical" | "high" | "medium" | "low" | "info";

/**
 * How far a finding's safety fact was proven up the evidence ladder.
 *
 * `high` requires the claim to have been run, `medium` to have been pointed at
 * or shown impossible, and `low` covers assertions and unproven claims.
 *
 * Validation only enforces the ladder's floor: `high`/`medium` are downgraded
 * to `low` when `evidence` is missing or is a named non-concrete marker. The
 * `high`-vs-`medium` split is advisory, since a free-form evidence string
 * cannot be verified.
 */
export type ReviewConfidence = "high" | "medium" | "low";

export type ReviewCategory =
  | "code-quality"
  | "bug"
  | "performance"
  | "security"
  | "testing"
  | "documentation"
  | "style";

export interface ReviewFeedbackItem {
  /** Priority level of the feedback */
  priority: ReviewPriority;

  /** Category of the feedback */
  category: ReviewCategory;

  /** File path relative to repository root */
  file?: string;

  /** Line number or range (e.g., "42" or "42-45") */
  line?: string;

  /** Description of the issue */
  issue: string;

  /**
   * How far the finding's safety fact was proven. Findings without evidence
   * are reported with `low` rather than dropped.
   */
  confidence?: ReviewConfidence;

  /**
   * Backing for the finding: a runnable check and its result, a real
   * `file:line`, or the literal `"unproven"`.
   */
  evidence?: string;

  /** Suggested fix or improvement */
  suggestion: string;

  /**
   * The verifier's unchecked claim that this requirement cannot be met in this
   * repository. `lib/agent/verify-scope.ts` validates it; auto-review ignores it.
   */
  outOfRepo?: unknown;
}

export interface ReviewFeedback {
  /** Overall summary of the review */
  summary: string;

  /** List of feedback items */
  items: ReviewFeedbackItem[];

  /** Whether the PR is approved (all issues are info/low priority) */
  approved: boolean;
}

export interface AutoReviewLoopOptions {
  /** GitHub repository (e.g., "owner/repo") */
  repository: string;

  /** PR number */
  prNumber: number;

  /** PR branch name (head branch) */
  prBranch: string;

  /** PR base/target branch (e.g., "main", "develop") */
  baseBranch: string;

  /** Agent harness to use for review */
  harness: import("@devintern/agent-harness").AgentHarness;
  /** Path to the agent CLI executable */
  executablePath: string;
  /** The pipeline step's own agent for the review, and model for the fixes */
  stepAgent?: import("./settings").StepAgentOptions;

  /** Maximum number of fix cycles; each fix is followed by a confirming review */
  maxIterations?: number;

  /** Minimum priority to address (default: medium) */
  minPriority?: ReviewPriority;

  /** Working directory for the repository */
  workingDir: string;

  /** Output directory for logs and artifacts */
  outputDir: string;

  /**
   * Skip pushing after each iteration.
   * When true, changes are committed but not pushed during auto-review.
   * Useful when running local hook validation before a single final push.
   */
  skipPush?: boolean;

  /** Replies from the operator (a trusted prompt section) reviews and fixes must respect. */
  operatorReply?: string;

  /**
   * Set when the implementation reported `blocked`: fix passes are told the
   * reason and asked to report whether it still applies.
   */
  reportedBlocker?: { reason?: string };

  /** Capture freshly written outputs before a later iteration can overwrite them. */
  onArtifact?: (artifact: import("../lib/artifacts/types").ArtifactInput) => Promise<void>;
}

/**
 * Why the auto-review loop ended.
 *
 * - `approved`: the last review approved with nothing blocking
 * - `no_blocking`: the last review had nothing blocking but did not approve
 * - `cap`: the review after the last allowed fix still had blocking findings
 * - `non_convergent`: stopped early because reviews stopped making progress
 * - `branch_mismatch`: the worktree left the PR branch, so the loop stopped before committing
 */
export type AutoReviewStopReason =
  | "approved"
  | "no_blocking"
  | "cap"
  | "non_convergent"
  | "branch_mismatch";

/** Which non-convergence check fired. */
export type NonConvergenceSignal = "flat_blocking_count" | "repeated_findings";

export interface AutoReviewLoopResult {
  /** Number of fix cycles performed (reviews = `history.length`, at most one more) */
  iterations: number;

  /** Whether the final review, of the code the loop leaves behind, had no blocking findings */
  success: boolean;

  /** Final review feedback */
  finalFeedback: ReviewFeedback;

  /** Blocking findings (at or above `minPriority`) from the final review; empty on success */
  unresolved: ReviewFeedbackItem[];

  /** Why the loop ended */
  stopReason: AutoReviewStopReason;

  /** Set when `stopReason` is `non_convergent`: the check that fired */
  nonConvergence?: NonConvergenceSignal;

  /** Commit the final review examined, when the working directory could report it. */
  commitSha?: string;

  /** One entry per review, in order */
  history: Array<{
    iteration: number;
    feedback: ReviewFeedback;
    addressed: ReviewFeedbackItem[];
    /** Commit this review examined, when the working directory could report it. */
    commitSha?: string;
    /** The summary block the fix pass after this review reported */
    fixSummary?: string;
    /** A bounded tail of the fix pass's output when it reported no summary block */
    fixOutputTail?: string;
    /** Outcome marker of the fix pass, recorded only when a blocker was reported */
    fixOutcome?: import("../lib/agent/implementation-outcome").ImplementationOutcome;
    /** Whether the pass that wrote `fixOutcome` had its changes committed */
    fixCommitted?: boolean;
  }>;
}
