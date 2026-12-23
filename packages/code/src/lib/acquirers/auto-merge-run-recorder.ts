/**
 * Run-store recording of auto-merge checks: one run per evaluation while it
 * executes, kept afterwards only when it says something (a decision, a first
 * CI wait, a quota deferral). Recording is best-effort: a store error is
 * logged and never stops a check.
 */

import type { AutoMergeResult } from "../review/auto-merge";
import type { RunStore } from "../state/run-recorder";
import { failureFromError } from "../state/run-outcome";

/** Where auto-merge checks are recorded. */
export interface AutoMergeRunRecording {
  runStore?: Pick<RunStore, "createRun" | "finishRun" | "discardRun"> &
    Partial<Pick<RunStore, "startStep">>;
  /** Harness recorded on runs; undefined when no agent review can run. */
  harness?: (repo: string) => string | undefined;
}

/** Records the watcher's checks in the run store; a no-op without one. */
export class AutoMergeRunRecorder {
  constructor(private readonly recording: AutoMergeRunRecording) {}

  /** Open an in-progress run so the dashboard shows the evaluation live. */
  begin(repo: string, prNumber: number): number | null {
    const { runStore } = this.recording;
    if (!runStore) return null;
    try {
      const harness = this.recording.harness?.(repo);
      return runStore.createRun({
        origin: "auto_merge",
        repo,
        prNumber,
        prUrl: `https://github.com/${repo}/pull/${prNumber}`,
        ...(harness ? { harness } : {}),
      });
    } catch (error) {
      console.warn(`⚠️  Run recording (auto-merge begin) failed: ${(error as Error).message}`);
      return null;
    }
  }

  /** Best-effort step marker on the open run. */
  step(runId: number | null, step: string): void {
    const { runStore } = this.recording;
    if (!runStore?.startStep || runId === null) return;
    try {
      runStore.startStep(runId, step);
    } catch (error) {
      console.warn(`⚠️  Run recording (auto-merge step) failed: ${(error as Error).message}`);
    }
  }

  /** Keep decisions in the run list; drop "not ready yet" checks. */
  end(runId: number | null, result: AutoMergeResult, repeatedCiWait: boolean): void {
    const { runStore } = this.recording;
    if (!runStore || runId === null) return;
    try {
      if (result.outcome === "merged") {
        runStore.finishRun(runId, "succeeded", result.message);
      } else if (result.outcome === "rejected") {
        // The merge gate held the PR for a human: a routine review hold.
        runStore.finishRun(runId, "escalated", result.message, {
          failure: { outcomeClass: "review_hold", stage: "auto_merge" },
        });
      } else if (result.outcome === "failed") {
        runStore.finishRun(runId, "failed", result.message, {
          failure: failureFromError(result.message, "auto_merge"),
        });
      } else if (
        result.outcome === "waiting" &&
        result.ciWait &&
        result.ciWaitProblem !== "pending" &&
        !repeatedCiWait
      ) {
        // Left open with a status comment and the review label: show why on
        // the dashboard. Recorded as `escalated` ("handed to a human") like
        // other holds, so run counts include CI waits; the same head can
        // still merge later without new commits. Pending checks resolve on
        // their own: a quiet wait, not an escalation.
        runStore.finishRun(runId, "escalated", result.message, {
          failure: { outcomeClass: "review_hold", stage: "auto_merge" },
        });
      } else if (result.outcome === "deferred" && result.retryAt !== undefined) {
        // Visible as waiting on quota until the review resumes.
        runStore.finishRun(runId, "deferred", result.message);
      } else {
        runStore.discardRun(runId);
      }
    } catch (error) {
      console.warn(`⚠️  Run recording (auto-merge end) failed: ${(error as Error).message}`);
    }
  }
}
