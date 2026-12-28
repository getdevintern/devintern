import { captureError, flushErrorTracking } from "@devintern/utils";
import { withoutAutoloadedEnv } from "../cli/autoloaded-env";
import { loadEnvironment } from "../cli/bootstrap";
import { setManualWorkspaceStateDir } from "../config/config-dir";
import { endRun } from "../state/run-recorder";
import { failureFromError } from "../state/run-outcome";
import {
  exitIfWorkerProviderBlocked,
  exitIfWorkerUsageLimit,
  PR_HEAD_MOVED_EXIT_CODE,
  isWorkerChild,
  PrHeadMovedError,
  TASK_SKIP_EXIT_CODE,
  WORKTREE_BUSY_EXIT_CODE,
  WorktreeBusyError,
} from "../worker/usage-limit-protocol";
import { workspaceCredentialsForChange } from "../workspace/manual-credentials";
import { ensureWorkspaceCodeState, resolveWorkspaceDir, workspaceDbPath } from "../workspace/paths";
import { truncateText } from "../utils/general";
import { parseAddressReviewArgs } from "./address-review-args";
import { parseAutoMergeArgs } from "./auto-merge-args";
import { parseResolveConflictsArgs } from "./resolve-conflicts-args";
import type { ResolveConflictsResult } from "./conflict-resolver";

export { parseAutoMergeArgs } from "./auto-merge-args";

/** Use a registered repo's workspace layers for manual PR commands. */
async function loadReviewEnvironment(changeUrl: string): Promise<void> {
  const credentials = await withoutAutoloadedEnv(() => workspaceCredentialsForChange(changeUrl));
  if (credentials) {
    const workspaceDir = resolveWorkspaceDir();
    ensureWorkspaceCodeState(workspaceDir);
    setManualWorkspaceStateDir(workspaceDir);
    Object.assign(process.env, credentials);
    // Run records and addressed-feedback state go to this workspace's DB.
    process.env.WEBHOOK_QUEUE_DB ||= workspaceDbPath(workspaceDir);
  }
  loadEnvironment(undefined, { skipProjectEnv: Boolean(credentials) });
}

/**
 * A successful manual resolve-conflicts proves the earlier worker-restart
 * exhaustion row for that PR is stale. The automatic path resolves it through
 * its recorded run; this CLI path does not create one, so clear it directly.
 */
async function clearBaseSyncExhaustion(prUrl: string): Promise<void> {
  try {
    const { parseChangeRequestUrl } = await import("../code-host/index");
    const identity = parseChangeRequestUrl(prUrl, {
      gitlabBaseUrl: process.env.GITLAB_CODE_HOST_URL,
    });
    if (!identity) return;
    const { resolveQueueDbPath, WebhookQueue } = await import("../state/webhook-queue");
    const queue = new WebhookQueue({ dbPath: resolveQueueDbPath() });
    try {
      queue.resolveBaseSyncExhausted(identity.projectPath, identity.number);
    } finally {
      queue.close();
    }
  } catch (error) {
    console.warn(`⚠️  Could not clear the base-sync notification: ${(error as Error).message}`);
  }
}

/**
 * Whether a manual `resolve-conflicts` result proves the remote branch no
 * longer needs the paused automatic base sync, so the stale restart-exhaustion
 * row can be cleared.
 *
 * A `resolved`/`clean` result only changed the remote when it was pushed:
 * with `--no-push` the merge is local, so the PR may still conflict. A
 * `skipped` result is benign (already up to date, closed, or a fork) and never
 * leaves a conflict behind.
 *
 * @param result - Resolver outcome and message
 * @param noPush - Whether `--no-push` kept the merge local
 */
export function shouldClearBaseSyncExhaustion(
  result: Pick<ResolveConflictsResult, "outcome">,
  noPush: boolean,
): boolean {
  if (result.outcome === "skipped") return true;
  return !noPush && (result.outcome === "clean" || result.outcome === "resolved");
}

/** `devintern address-review <pr-url>` — manually address PR/MR review feedback. */
export async function runAddressReviewCommand(args: string[]): Promise<void> {
  const parsed = parseAddressReviewArgs(args);
  if (!parsed) return;
  const { prUrl, ...options } = parsed;

  if (!prUrl) {
    console.error("❌ Error: PR URL is required");
    console.error("");
    console.error("Usage: devintern address-review <pr-url>");
    console.error("Run 'devintern address-review --help' for more information.");
    process.exit(1);
  }

  try {
    await loadReviewEnvironment(prUrl);
    const { addressReview } = await import("./address");
    const { selected, provider } = await addressReview(prUrl, options);
    // Tell the worker that no agent ran. Not for GitLab: its poller settles its
    // notes on a clean exit and retries a skipped run. Manual runs exit 0.
    if (!selected && provider === "github" && isWorkerChild()) {
      process.exitCode = TASK_SKIP_EXIT_CODE;
    }
  } catch (error) {
    if (exitIfWorkerUsageLimit(error) || exitIfWorkerProviderBlocked(error)) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof WorktreeBusyError) {
      // Another job holds the worktree: defer without a failed run or an
      // error report; the parent maps this exit code to "deferred".
      endRun("deferred", message);
      console.warn(`⏳ ${message}`);
      process.exit(WORKTREE_BUSY_EXIT_CODE);
    }
    if (error instanceof PrHeadMovedError) {
      // `--expected-head` is stale: refused before any run opened, the agent
      // ran, or anything was pushed. Not a failure, so no error report; the
      // worker maps this exit code to "superseded" and keeps its retry budget.
      console.error(`❌ Error: ${message}`);
      process.exit(PR_HEAD_MOVED_EXIT_CODE);
    }
    // Close any run record addressReview opened before it failed (no-op
    // when none is active — addressReview also ends runs it completes).
    endRun("failed", message, { failure: failureFromError(error, "address_review") });
    captureError(error, { command: "address-review", prUrl });
    console.error(`❌ Error: ${message}`);
    // This is a handled exception, so the process-level fatal handlers do
    // not run. Flush explicitly before the subprocess reports failure.
    await flushErrorTracking();
    process.exit(1);
  }
}

/**
 * `devintern resolve-conflicts <pr-url>` — catch a PR branch up with its base,
 * resolving merge conflicts with the agent when needed. Also invoked by the
 * worker for its own PRs.
 */
export async function runResolveConflictsCommand(args: string[]): Promise<void> {
  const { prUrl, noPush, verbose, expectedHeadSha, expectedBaseSha } =
    parseResolveConflictsArgs(args);

  if (!prUrl) {
    console.error("❌ Error: PR URL is required");
    console.error("");
    console.error("Usage: devintern resolve-conflicts <pr-url>");
    process.exit(1);
  }

  try {
    await loadReviewEnvironment(prUrl);
    const { resolveConflictsOnPr } = await import("./conflict-resolver");
    const result = await resolveConflictsOnPr(prUrl, {
      noPush,
      verbose,
      expectedHeadSha,
      expectedBaseSha,
    });
    if (shouldClearBaseSyncExhaustion(result, noPush)) {
      await clearBaseSyncExhaustion(prUrl);
    }
    const resultFd = Number(process.env.DEVINTERN_RESULT_FD);
    if (Number.isInteger(resultFd) && resultFd >= 3) {
      const { writeSync } = await import("fs");
      writeSync(resultFd, `${JSON.stringify(result)}\n`);
    }
    if (result.outcome === "skipped") {
      console.log(`⏭️  Skipped: ${result.message}`);
    } else if (result.outcome === "failed") {
      // A landed-but-unconfirmed failure means the merge commit IS on the
      // PR branch even though verification failed; only the other failure
      // kinds leave the PR untouched.
      const untouchedHint =
        result.failureKind === "landed-but-unconfirmed" || result.failureKind === "base-churn"
          ? "The merge commit is on the branch; see the PR for details."
          : "No changes landed on the PR; see the PR comment for details.";
      console.error(`❌ Failed: ${result.message}. ${untouchedHint}`);
    } else if (result.outcome === "deferred") {
      console.log(`⏳ Deferred: ${result.message}`);
    }
    process.exitCode = result.outcome === "failed" ? 1 : result.outcome === "deferred" ? 2 : 0;
  } catch (error) {
    if (exitIfWorkerUsageLimit(error) || exitIfWorkerProviderBlocked(error)) {
      return;
    }
    console.error(`❌ Error: ${(error as Error).message}`);
    // Thrown (unexpected) resolution errors are user actions that failed —
    // reported like address-review; `failed`/`deferred` outcomes above are
    // expected results and stay unreported.
    captureError(error, { command: "resolve-conflicts", prUrl });
    await flushErrorTracking();
    process.exitCode = 1;
  }
}

/** Longest error message recorded as the run's reason. */
const FAILURE_RECORD_MESSAGE_MAX = 500;

/**
 * Report an unexpected auto-merge error to the parent over the result fd, so
 * the run records the real error instead of "the task process died". No-op
 * when the parent gave no fd (manual runs).
 */
async function writeAutoMergeFailureRecord(error: unknown): Promise<void> {
  const resultFd = Number(process.env.DEVINTERN_RESULT_FD);
  if (!Number.isInteger(resultFd) || resultFd < 3) return;
  try {
    const { writeSync } = await import("fs");
    const message = truncateText(
      error instanceof Error ? error.message : String(error),
      FAILURE_RECORD_MESSAGE_MAX,
    );
    writeSync(resultFd, `${JSON.stringify({ outcome: "failed", message, reviewed: false })}\n`);
  } catch {
    // The parent falls back to the exit status.
  }
}

/**
 * `devintern auto-merge <pr-url>` — merge a PR when it passes the auto-merge
 * gates (preconditions, path policy, optional agent review). Also invoked by
 * the worker for its own PRs with the workspace's policy as flags.
 */
export async function runAutoMergeCommand(args: string[]): Promise<void> {
  const parsed = parseAutoMergeArgs(args, await import("./merge-gate"));
  if (!parsed) return;
  const { prUrl, expectedHeadSha, dryRun, lastAttempt, ciWaitPosted, verbose, policy } = parsed;

  if (!prUrl) {
    console.error("❌ Error: PR URL is required");
    console.error("");
    console.error("Usage: devintern auto-merge <pr-url>");
    process.exit(1);
  }

  try {
    await loadReviewEnvironment(prUrl);
    const { autoMergePr } = await import("./auto-merge");
    const result = await autoMergePr(prUrl, {
      policy,
      expectedHeadSha,
      dryRun,
      lastAttempt,
      ...(ciWaitPosted ? { ciWaitPosted } : {}),
      verbose,
    });
    const resultFd = Number(process.env.DEVINTERN_RESULT_FD);
    if (Number.isInteger(resultFd) && resultFd >= 3) {
      const { writeSync } = await import("fs");
      writeSync(resultFd, `${JSON.stringify(result)}\n`);
    }
    const icon: Record<typeof result.outcome, string> = {
      merged: "🔀 Merged",
      "would-merge": "✅ Would merge",
      rejected: "🛑 Not merging",
      waiting: "⏳ Not ready",
      skipped: "⏭️  Skipped",
      failed: "❌ Failed",
      deferred: "⏳ Deferred",
    };
    const line = `${icon[result.outcome]}: ${result.message}`;
    if (result.outcome === "failed") console.error(line);
    else console.log(line);
    process.exitCode = result.outcome === "failed" ? 1 : result.outcome === "deferred" ? 2 : 0;
  } catch (error) {
    if (exitIfWorkerUsageLimit(error) || exitIfWorkerProviderBlocked(error)) {
      return;
    }
    console.error(`❌ Error: ${(error as Error).message}`);
    await writeAutoMergeFailureRecord(error);
    captureError(error, { command: "auto-merge", prUrl });
    await flushErrorTracking();
    process.exitCode = 1;
  }
}
