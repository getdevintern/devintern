/** Construction options of the CI failure watcher. */
import type { CiProvider } from "../code-host/ci-provider";
import type { WebhookQueue } from "../state/webhook-queue";
import type { AgentPrCloseReason, AgentPrMergeDetails, WorkerState } from "../state/worker-state";
import type { CiFixResult } from "./ci-fix-cli";

export interface CiFailureWatcherAcquirerOptions {
  intervalSeconds: number;
  workerState: WorkerState;
  queue: WebhookQueue;
  provider: CiProvider;
  /**
   * Fix CI failures on one PR given a feedback JSON path (injected for
   * tests). Resolves success when the fix was committed and pushed.
   */
  fixPr: (
    repo: string,
    prNumber: number,
    feedbackPath: string,
    expectedHeadSha: string,
  ) => Promise<CiFixResult>;
  /**
   * Settle the `in_progress` CI-fix run after a failed `fixPr`. The child that
   * owns the run may have been killed before it could close it; failing it
   * here keeps the restart reaper from counting the same attempt twice.
   */
  settleCiFixRun?: (repo: string, prNumber: number) => void;
  /**
   * The cleaned explanation of the latest repair that made no change on this
   * head, for the exhausted-attempt comment.
   */
  readNoChangeExplanation?: (repo: string, prNumber: number, headSha: string) => string | undefined;
  /**
   * Ids of the CI results on this head for which a repair made no change and
   * explained why. They never start another repair.
   */
  readExplainedFailureIds?: (repo: string, prNumber: number, headSha: string) => Set<string>;
  /** Max consecutive failed autofix attempts per PR (default 3). */
  maxAttempts?: number;
  /** Live workspace switch; false suppresses all GitHub polling and fixes. */
  enabled?: () => boolean;
  /**
   * Whether base sync can merge the base branch into a PR held for the base's
   * own CI failure. Absent or false: the PR is repaired once the base recovers.
   */
  canMergeBase?: () => boolean;
  /** Whether the worker is rejecting new jobs; CI is observed but no repair starts. */
  admissionsBlocked?: () => boolean;
  /** Clock override for deterministic scheduling tests. */
  now?: () => number;
  verbose?: boolean;
  /** Optional provider-specific watch list; defaults to registered GitHub PRs. */
  watchedChanges?: () => Array<{ repo: string; prNumber: number }>;
  /** Optional provider-specific close operation. */
  markClosed?: (
    repo: string,
    prNumber: number,
    reason?: AgentPrCloseReason,
    merge?: AgentPrMergeDetails,
  ) => void;
  /** Durable key namespace; defaults to `github`. */
  namespace?: string;
  /** Human-readable provider label used for missing-log diagnostics. */
  ciProviderLabel?: string;
  /** Provider-native display reference, for example `group/project!17`. */
  describeChange?: (repo: string, prNumber: number) => string;
  /** Provider-native project path stored in CI feedback. */
  feedbackRepository?: (repo: string) => string;
  /** Recovery sentence appended to the exhausted-attempt comment. */
  escalationRecoveryText?: string;
}
