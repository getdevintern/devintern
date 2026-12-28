/**
 * Run Records
 *
 * Structured, queryable record of how each ticket (or PR mention) was
 * handled, persisted in the shared workspace `queue.db`. One `runs`
 * row per attempt; one `run_stages` row per pipeline stage. Captured from
 * day one because run history cannot be backfilled — today's artifacts are
 * loose files under the output directory.
 *
 * Storage lives in `RunStore` (`run-store.ts`) and the record shapes in
 * `run-types.ts`; both are re-exported here for existing importers.
 *
 * The module-level `beginRun`/`recordRunStage`/`endRun` helpers instrument
 * the (strictly sequential) task pipeline. Every call is best-effort:
 * recording must never fail or slow a run.
 */
import { existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import { runOutputsPath } from "../workspace/paths";
import { ingestRunOutputsFile, RUN_ID_ENV, RUN_OUTPUTS_ENV } from "./run-outputs";
import type { FinishedAgentUsage, StartedAgentUsage } from "./run-agent-usage";
import type { RunModelRouting } from "../agent/model-routing";
import type { RunSuggestion } from "../agent/run-suggestions";
import type { RunFailure } from "./run-outcome";
import { RunStore, warnRunRecordingFailure } from "./run-store";
import type {
  RunMeta,
  RunOrigin,
  RunOutcomeDetail,
  RunPush,
  RunStage,
  RunStageRecord,
  RunStatus,
  StageStatus,
} from "./run-types";
import { resolveQueueDbPath } from "./webhook-queue";

export { RunStore } from "./run-store";
export type {
  DeadRunSelector,
  ReapOrphanedRunsOptions,
  RunFilter,
  RunMeta,
  RunOrigin,
  RunOutcomeDetail,
  RunRecord,
  RunStage,
  RunStageRecord,
  RunStatus,
  StageStatus,
} from "./run-types";
export { MAX_DETAIL_LENGTH } from "./run-stage-rows";

// ---------------------------------------------------------------------------
// Module-level current-run context.
//
// Task processing is strictly sequential (CLI lock manager; webhook PQueue
// with concurrency 1), so a single ambient run id is safe and avoids
// threading a recorder through the deeply nested pipeline.
// ---------------------------------------------------------------------------

let currentStore: RunStore | null = null;
let currentRunId: number | null = null;
let currentRunMeta: RunMeta | null = null;
/** First classified failure noted for the current run (see {@link noteRunFailure}). */
let pendingFailure: RunFailure | null = null;
let currentRunPrUrl: string | null = null;

/**
 * Identity of the run currently being processed, for ambient consumers such
 * as the harness-log sink that need to attribute an execution to a run.
 */
export interface ActiveRunContext {
  id: number;
  origin: RunOrigin;
  taskKey?: string;
  harness?: string;
}

/**
 * The run currently being processed, or null when no run is active (e.g. a
 * spawn from a code path that does not record runs, or between the end of one
 * run and the start of the next). Task processing is strictly sequential, so
 * there is at most one active run.
 */
export function getActiveRunContext(): ActiveRunContext | null {
  if (currentRunId === null || currentRunMeta === null) {
    return null;
  }
  return {
    id: currentRunId,
    origin: currentRunMeta.origin,
    taskKey: currentRunMeta.taskKey,
    harness: currentRunMeta.harness,
  };
}

/**
 * Drop the cached store and active run. Tests only: test files share this
 * module, and a store opened by an earlier one may point at a deleted database.
 */
export function resetRunRecorder(): void {
  currentStore?.close();
  currentStore = null;
  currentRunId = null;
  currentRunMeta = null;
  currentRunPrUrl = null;
  pendingFailure = null;
  restoreRunIdentity();
}

/**
 * Start recording a run. Replaces any dangling previous context.
 *
 * @param meta - Run origin and metadata
 */
export function beginRun(meta: RunMeta): void {
  pendingFailure = null;
  currentRunPrUrl = null;
  try {
    currentStore ??= new RunStore();
    currentRunId = currentStore.createRun(meta);
    currentRunMeta = meta;
    exportRunIdentity(currentRunId);
  } catch (error) {
    currentRunId = null;
    currentRunMeta = null;
    restoreRunIdentity();
    warnRunRecordingFailure("begin", error);
  }
}

/** Identity env values present before this process exported its own run's. */
let inheritedIdentity: { runId?: string; outputs?: string } | null = null;

/**
 * Export the active run's id and outputs file into `process.env`, so every
 * harness spawned while the run is active (they all inherit or spread
 * `process.env`) sees `DEVINTERN_RUN_ID` / `DEVINTERN_RUN_OUTPUTS`.
 */
function exportRunIdentity(runId: number): void {
  inheritedIdentity ??= {
    runId: process.env[RUN_ID_ENV],
    outputs: process.env[RUN_OUTPUTS_ENV],
  };
  const outputs = runOutputsPath(runId);
  process.env[RUN_ID_ENV] = String(runId);
  process.env[RUN_OUTPUTS_ENV] = outputs;
  try {
    // Tools may append with plain shell redirection, so the directory must exist.
    mkdirSync(dirname(outputs), { recursive: true, mode: 0o700 });
  } catch (error) {
    warnRunRecordingFailure("outputs-dir", error);
  }
}

/** Put back whatever identity env this process inherited from its parent. */
function restoreRunIdentity(): void {
  if (!inheritedIdentity) return;
  for (const [key, value] of [
    [RUN_ID_ENV, inheritedIdentity.runId],
    [RUN_OUTPUTS_ENV, inheritedIdentity.outputs],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  inheritedIdentity = null;
}

/** Track step execution without allowing observability failures to stop work. */
export function beginRunStep(step: string): () => void {
  const store = currentStore;
  const runId = currentRunId;
  if (!store || runId === null) return () => {};
  try {
    const startedAt = store.startStep(runId, step);
    return () => {
      try {
        store.completeStep(runId, step, startedAt);
      } catch (error) {
        warnRunRecordingFailure("step-exit", error);
      }
    };
  } catch (error) {
    warnRunRecordingFailure("step-entry", error);
    return () => {};
  }
}

/** Stage outcome, summary, detail, and when its work began (the dashboard orders by it). */
interface RunStageInput {
  status: StageStatus;
  summary?: string;
  detail?: unknown;
  startedAt?: number;
}

/**
 * Record a pipeline stage for the current run (no-op when no run is active).
 *
 * @param stage - Pipeline stage name
 * @param data - Stage outcome, summary, and optional structured detail
 */
export function recordRunStage(stage: RunStage, data: RunStageInput): void {
  if (currentRunId !== null) {
    recordStageForRun(currentRunId, stage, data);
  }
}

/**
 * Append a stage to a specific run, even one that ended: post-run consumers
 * (automatic defect reports) run after {@link endRun}. No-op without a store.
 *
 * @param runId - Run id captured before the run ended
 * @param stage - Pipeline stage name
 * @param data - Stage outcome, summary, and optional structured detail
 */
export function recordStageForRun(runId: number, stage: RunStage, data: RunStageInput): void {
  if (currentStore === null) {
    return;
  }
  try {
    const detail = data.detail === undefined ? undefined : JSON.stringify(data.detail);
    const { status, summary, startedAt } = data;
    currentStore.addStage(runId, stage, status, summary, detail, startedAt);
  } catch (error) {
    warnRunRecordingFailure(`stage:${stage}`, error);
  }
}

/**
 * Replace a stage already recorded for the current run (no-op when no run is
 * active or the stage was never written).
 *
 * Used when a later phase corrects an early record — the implementation stage
 * is written before finalize, which may then discover that verification
 * halted. Keeping a single row means the dashboard and session pickup both see
 * the corrected status.
 *
 * @param stage - Pipeline stage name
 * @param data - Corrected stage outcome, summary, and optional structured detail
 */
export function replaceRunStage(stage: RunStage, data: RunStageInput): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    const detail = data.detail === undefined ? undefined : JSON.stringify(data.detail);
    const { status, summary, startedAt } = data;
    currentStore.replaceStage(currentRunId, stage, status, summary, detail, startedAt);
  } catch (error) {
    warnRunRecordingFailure(`stage:${stage}`, error);
  }
}

/**
 * Latest record for a stage on the current run, when one exists.
 *
 * @param stage - Pipeline stage name
 */
export function latestRunStage(stage: RunStage): RunStageRecord | undefined {
  if (currentStore === null || currentRunId === null) {
    return undefined;
  }
  try {
    return currentStore
      .listStages(currentRunId)
      .filter((record) => record.stage === stage)
      .at(-1);
  } catch {
    // Recording is best-effort; a read failure means "not recorded yet".
    return undefined;
  }
}

/**
 * Whether the current run already recorded a stage.
 *
 * Used where a stage is written early (before auto-review can interrupt the
 * process) and the later pipeline pass must not duplicate or regress it.
 *
 * @param stage - Pipeline stage name
 */
export function hasRunStage(stage: RunStage): boolean {
  if (currentStore === null || currentRunId === null) {
    return false;
  }
  try {
    return currentStore.listStages(currentRunId).some((record) => record.stage === stage);
  } catch {
    // Recording is best-effort; a read failure means "not recorded yet".
    return false;
  }
}

/**
 * Store the agent's follow-up suggestions for the current run (no-op when no
 * run is active or there are none).
 *
 * @param suggestions - Validated suggestions parsed from the final report
 */
export function recordRunSuggestions(suggestions: readonly RunSuggestion[]): void {
  if (currentStore === null || currentRunId === null || suggestions.length === 0) {
    return;
  }
  try {
    currentStore.saveSuggestions(currentRunId, suggestions);
  } catch (error) {
    warnRunRecordingFailure("suggestions", error);
  }
}

/**
 * Record that an agent process of a run started. The run may belong to the
 * worker that spawned this process, which then has no store of its own open.
 *
 * @param row - Run, step, and what the process was configured with
 * @param startedAt - Epoch ms when the process started
 * @returns Completes the row; undefined when nothing was recorded
 */
export function beginAgentUsage(
  row: StartedAgentUsage,
  startedAt: number,
): ((end: FinishedAgentUsage) => void) | undefined {
  let opened: RunStore | undefined;
  try {
    if (!currentStore) {
      if (!existsSync(resolveQueueDbPath())) return undefined;
      opened = new RunStore();
    }
    const store = currentStore ?? opened;
    const id = store?.agentUsage.start(row, startedAt);
    if (!store || id === undefined) {
      opened?.close();
      return undefined;
    }
    return (end) => {
      try {
        store.agentUsage.finish(id, end);
      } catch (error) {
        warnRunRecordingFailure("agent-usage", error);
      } finally {
        opened?.close();
      }
    };
  } catch (error) {
    opened?.close();
    warnRunRecordingFailure("agent-usage", error);
    return undefined;
  }
}

/** URL of the PR the current run opened or updated, if any. */
export function getActiveRunPrUrl(): string | undefined {
  return currentRunId === null ? undefined : (currentRunPrUrl ?? undefined);
}

/**
 * Attach the created PR to the current run (no-op when no run is active).
 *
 * @param pr - Repo slug, PR number, and URL
 */
export function recordRunPr(pr: { repo?: string; prNumber?: number; url?: string }): void {
  if (currentRunId !== null && pr.url) currentRunPrUrl = pr.url;
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunPr(currentRunId, pr);
  } catch (error) {
    warnRunRecordingFailure("pr", error);
  }
}

/**
 * Record on the current run that PR creation failed after the push (no-op
 * when no run is active). The dependency gate reads it so a dependent task
 * does not start from a default branch that lacks this run's work.
 *
 * @param message - Failure message
 */
export function recordRunPrFailure(message: string): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunPrFailure(currentRunId, message);
  } catch (error) {
    warnRunRecordingFailure("pr-failure", error);
  }
}

/**
 * Record a push of the current run's work branch (no-op when no run is
 * active). Called before the push with no `confirmed`, and again once it
 * succeeded: a stop request reads this to say what the run left behind.
 *
 * @param push - Branch, commit, and whether the push is known to have landed
 */
export function recordRunPush(push: RunPush): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunPush(currentRunId, push);
  } catch (error) {
    warnRunRecordingFailure("push", error);
  }
}

/**
 * Attach the working branch to the current run (no-op when no run is active).
 * Called once the pipeline has created or resumed the feature branch, since
 * the actual branch name can gain an attempt suffix that is unknowable at
 * `beginRun` time.
 *
 * @param branch - Git branch the run operates on
 */
export function recordRunBranch(branch: string): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunBranch(currentRunId, branch);
  } catch (error) {
    warnRunRecordingFailure("branch", error);
  }
}

/**
 * Override the harness recorded for the current run (no-op when no run is
 * active). Called once a task description's execution preference resolved to a
 * different harness than the one resolved at startup, so run history and the
 * dashboard attribute the run correctly.
 *
 * @param harness - Effective harness id
 */
export function recordRunHarness(harness: string): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunHarness(currentRunId, harness);
    if (currentRunMeta) {
      currentRunMeta.harness = harness;
    }
  } catch (error) {
    warnRunRecordingFailure("harness", error);
  }
}

/**
 * Record which rule chose the current run's implementation model.
 *
 * @param decision - Rule, model, and split
 * @returns Whether it was stored; a split that was not must not be applied
 */
export function recordRunModelRouting(decision: RunModelRouting): boolean {
  if (currentStore === null || currentRunId === null) {
    return false;
  }
  try {
    return currentStore.modelRouting.set(currentRunId, decision);
  } catch (error) {
    warnRunRecordingFailure("model-routing", error);
    return false;
  }
}

/**
 * Attach the originating tracker ticket to the current run (no-op when no run
 * is active). Used to snapshot the ticket's title and description once task
 * details are formatted, preserving what was asked even if the ticket changes later.
 *
 * @param ticket - Ticket key, web URL, title, and/or markdown description
 */
export function recordRunTicket(ticket: {
  key?: string;
  url?: string;
  title?: string;
  description?: string;
}): void {
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    currentStore.setRunTicket(currentRunId, ticket);
  } catch (error) {
    warnRunRecordingFailure("ticket", error);
  }
}

/**
 * Mark a specific run as a clean stop once its interruption feedback has been
 * handled (no-op when no run has been recorded in this process). Best-effort:
 * a storage failure is logged and left for orphan recovery to treat as an
 * unreported crash, which only ever means a duplicate comment — never a
 * stranded ticket.
 *
 * The run id is captured by the caller when the stop signal arrives, so a run
 * the process starts while shutdown feedback is still being delivered is never
 * mislabelled.
 *
 * @param runId - Run id captured at signal time
 */
export function markRunCleanStop(runId: number): void {
  if (currentStore === null) {
    return;
  }
  try {
    currentStore.markCleanStop(runId);
  } catch (error) {
    warnRunRecordingFailure("clean-stop", error);
  }
}

/**
 * Classify the current run's failure at the point it is known (a stage's
 * catch block, a step's halt). The first note wins: a later, more generic
 * failure path (the incomplete-implementation escalation, the task failure
 * handler) must not overwrite the real cause. No-op when no run is active.
 *
 * @param failure - Class, failing stage, and redacted cause
 */
export function noteRunFailure(failure: RunFailure): void {
  if (currentRunId === null || pendingFailure !== null) return;
  pendingFailure = failure;
}

/** The current run's last recorded step (see {@link beginRunStep}), if any. */
export function currentRunStep(): string | undefined {
  if (currentStore === null || currentRunId === null) return undefined;
  try {
    return currentStore.getRun(currentRunId)?.step;
  } catch {
    return undefined;
  }
}

/** The branch recorded for the current run, if any. */
export function currentRunBranch(): string | undefined {
  if (currentStore === null || currentRunId === null) return undefined;
  try {
    return currentStore.getRun(currentRunId)?.branch;
  } catch {
    return undefined;
  }
}

/** The failure noted for the current run, if any. */
export function pendingRunFailure(): RunFailure | undefined {
  return pendingFailure ?? undefined;
}

/**
 * Finish the current run and clear the context (no-op when no run is active).
 *
 * A failure noted with {@link noteRunFailure} takes precedence over
 * `outcome.failure` (the caller's default for its path).
 *
 * @param status - Terminal status
 * @param reason - Optional human-readable reason
 * @param outcome - Default classification and work status for this path
 */
export function endRun(
  status: Exclude<RunStatus, "in_progress">,
  reason?: string,
  outcome: RunOutcomeDetail = {},
): void {
  const failure = pendingFailure ?? outcome.failure;
  pendingFailure = null;
  if (currentStore === null || currentRunId === null) {
    return;
  }
  try {
    ingestRunOutputsFile(currentStore, currentRunId, runOutputsPath(currentRunId));
    currentStore.finishRun(currentRunId, status, reason, {
      ...(failure ? { failure } : {}),
      ...(outcome.work ? { work: outcome.work } : {}),
    });
  } catch (error) {
    warnRunRecordingFailure("end", error);
  } finally {
    currentRunId = null;
    currentRunMeta = null;
    restoreRunIdentity();
  }
}
