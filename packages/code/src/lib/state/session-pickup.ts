/**
 * Session pickup
 *
 * On worker restart or a dashboard retry, in-flight work used to be redone from
 * scratch. The run store already records the branch a run worked on and the
 * agent's own implementation report; this module reconstructs that state and
 * decides whether a re-run can inherit it ("resume") or must start over
 * ("fresh").
 *
 * A pickup is inheritance: the prior attempt already paid for reading the code,
 * cloning the worktree, and producing changes. Resuming reuses its branch and
 * hands the prior report to the next agent so it continues instead of
 * re-deriving. A branch with real commits ahead of its base is resumable even
 * when the report is missing (legacy/interrupted runs) or the implementation
 * stage failed before delivery (incomplete, commit, or review halt). When a
 * commit probe is supplied it decides for every status — the stage is written
 * before delivery runs, so a succeeded stage plus a report can still describe
 * an empty branch. Incomplete state (no branch, no report and no landed
 * commits, or a branch that no longer exists) falls back to a fresh run.
 *
 * A `deferred` run (usage limit, agent CLI that could not start) is resumed on
 * its branch whenever that branch still exists: its work may be a local WIP
 * commit, uncommitted in a kept worktree, or not begun yet, and the retry must
 * not cut a new branch next to it. {@link SessionPickup.deferred} says how far
 * the interrupted attempt got. The exception is a deferral that left
 * secret-looking files uncommitted: resuming carries those files into the
 * delivery commit, so its branch is left to a human and the retry starts fresh.
 * So does a deferral on a branch whose recorded PR was merged or closed while
 * the task waited (see {@link SessionPickupOptions.deferredChangeRequest}).
 *
 * A `succeeded` run is normally final. Explicit re-queues of ad-hoc tasks opt
 * in to resuming one whose branch was pushed without a PR or whose PR is still
 * open (see {@link SessionPickupOptions.reopenSucceeded}).
 *
 * Every read is best-effort: a storage or parse error degrades to "fresh", the
 * safe default.
 */

import {
  isBlockedOutcomeReason,
  isPrDeliveryFailedReason,
  isWithheldSecretsReason,
} from "../agent/implementation-outcome";
import { interruptedAgentSession } from "./agent-session-record";
import type { RecordedAgentSession } from "./agent-session-record";
import type { RunRecord, RunStatus, RunStore, StageStatus } from "./run-recorder";

/** Terminal statuses whose runs are candidates for pickup. */
export const PICKUP_STATUSES: readonly RunStatus[] = [
  "failed",
  "escalated",
  "abandoned",
  "deferred",
];

/** Run statuses that qualify a run as a pickup candidate. */
export type PickupRunStatus = "failed" | "escalated" | "abandoned" | "deferred";

/** Code-host PR/MR state for a branch: any open, all merged/closed, or none. */
export type ChangeRequestState = "open" | "closed" | "none";

/**
 * Env marker carrying the run a retry targets (`retry.runId`), so the pipeline
 * resolves pickup from that specific run instead of guessing by task key. Set
 * by the fleet executor for dashboard and orphan-recovery retries.
 */
export const PICKUP_RUN_ID_ENV = "DEVINTERN_PICKUP_RUN_ID";

/** Parse a `DEVINTERN_PICKUP_RUN_ID` value, ignoring malformed input. */
export function parsePickupRunId(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/**
 * Env marker carrying the enqueue time (epoch ms) of the injected queue row a
 * `worker add` task runs for. Runs that started before it belong to an earlier
 * task that happened to share the `local-<slug>` key (settled rows are pruned,
 * so a later `worker add` with the same title can reuse the key), never to a
 * re-queue of this row. Set by the injected-task acquirer.
 */
export const INJECTED_CREATED_AT_ENV = "DEVINTERN_INJECTED_CREATED_AT";

/** Parse a `DEVINTERN_INJECTED_CREATED_AT` value, ignoring malformed input. */
export function parseInjectedCreatedAt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const at = Number(raw);
  return Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

/**
 * Choose how {@link resolveSessionPickup} should select the run to resume. A
 * run id pinned by the retry (via {@link PICKUP_RUN_ID_ENV}) wins; otherwise
 * the current run is excluded so the immediately preceding terminal attempt is
 * selected instead of the just-opened `in_progress` run shadowing it.
 *
 * @param currentRunId - Run the pipeline just opened, excluded when unpinned
 * @param env - Environment to read the pinned run id from (defaults to process.env)
 */
export function pickupSelection(
  currentRunId: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { runId?: number; excludeRunId?: number } {
  const runId = parsePickupRunId(env[PICKUP_RUN_ID_ENV]);
  return runId !== undefined ? { runId } : { excludeRunId: currentRunId };
}

/** An agent session a usage limit interrupted, and the run it was recorded on. */
export interface InterruptedSession extends RecordedAgentSession {
  /** When the interrupted run started (epoch ms). */
  runStartedAt: number;
  /** Ticket snapshot of that run, to detect a task edited since. */
  taskDescription?: string;
}

/** How far a deferred attempt (and the deferred attempts before it) got. */
export interface DeferredProgress {
  /** The feasibility check is behind it, so a retry does not repeat it. */
  feasibilityDone: boolean;
  /**
   * Agent sessions usage limits interrupted during implementation, newest
   * first and at most one per harness. Set when any is known.
   */
  interruptedSessions?: InterruptedSession[];
  /** Set when the agent's implementation session completed: delivery can resume. */
  implementation?: {
    /** When the run that recorded the implementation started (epoch ms). */
    runStartedAt: number;
    /** Step that was running when that run was deferred. */
    step: string;
    report?: string;
    briefing?: string;
    /** Ticket snapshot of that run, to detect a task edited since. */
    taskDescription?: string;
  };
}

/** Reconstructed state from a prior, interrupted run. */
export interface SessionPickup {
  runId: number;
  taskKey: string;
  /**
   * Terminal status the prior run ended in. `succeeded` only when
   * {@link SessionPickupOptions.reopenSucceeded} allowed an undelivered branch.
   */
  status: PickupRunStatus | "succeeded";
  /** Feature branch the prior run created or resumed. */
  branch: string;
  /** Attempt number of the prior run (1-based), when recorded. */
  attempt?: number;
  /** The agent's own implementation report from the prior run. */
  report?: string;
  /** Best-effort description of changes already landed on the branch. */
  landed?: string;
  /** PR the prior run created, when one was recorded. */
  prUrl?: string;
  /** Why the prior run stopped (its recorded outcome reason). */
  outcomeReason?: string;
  repo?: string;
  team?: string;
  /** Set when the prior run was deferred. */
  deferred?: DeferredProgress;
}

/** Resume the recorded session, or start fresh because state is incomplete. */
export type SessionPickupDecision =
  | { kind: "resume"; session: SessionPickup }
  | { kind: "fresh"; reason: string };

/** Run-store slice the resolver reads. */
export type SessionPickupRunStore = Pick<RunStore, "getRun" | "listRuns" | "listStages">;

export interface SessionPickupOptions {
  runStore: SessionPickupRunStore;
  taskKey: string;
  /** Task keys are only unique within this tracker/team/repository context. */
  scope?: Partial<Pick<RunRecord, "tracker" | "team" | "repo" | "origin" | "automationId">>;
  /** Prefer this specific run (e.g. the run a dashboard retry targeted). */
  runId?: number;
  /**
   * Run id to ignore when falling back to the latest task run. The pipeline
   * opens the current run before resolving pickup, so without this the
   * just-created `in_progress` run shadows the prior terminal run and every
   * pickup degrades to fresh.
   */
  excludeRunId?: number;
  /**
   * Optional existence probe for the recorded branch. When it resolves false,
   * the resolver falls back to a fresh run. Absent → trust the record.
   */
  branchExists?: (branch: string) => boolean | Promise<boolean>;
  /**
   * Optional probe for commits on the recorded branch ahead of its target base.
   *
   * Older/interrupted runs can carry real implementation commits without a
   * saved report (the stage used to be written only after auto-review). The
   * stage is also written before commit/verify/auto-review, so even a
   * `succeeded` stage with a report can predate delivery: a crash or SIGTERM
   * during those phases leaves an empty branch behind. Whenever this probe is
   * supplied it is authoritative — resume requires landed commits regardless
   * of the report. Absent → a report from a stage that did not fail is trusted;
   * false → the run stays fresh.
   */
  hasLandedCommits?: (session: { branch: string; run: RunRecord }) => boolean | Promise<boolean>;
  /**
   * Opt-in: also resume a `succeeded` run whose branch was left undelivered or
   * still awaits review, instead of starting a fresh `-attempt-N` branch.
   *
   * Explicit re-queues of ad-hoc tasks (`worker add --resume`, dashboard
   * re-queue) set this: a run can succeed and still fail its PR step (for
   * example on bad credentials), leaving a pushed branch without a PR. Such a
   * run resumes when its branch has landed commits and either recorded no PR
   * (pushed without a PR) or its PR is still open. A recorded PR that is no
   * longer open (merged or closed), or whose state cannot be confirmed, keeps
   * the fresh-branch path. The probe is consulted even when the run recorded
   * no PR: a PR opened by hand from the branch and then merged or closed also
   * keeps the fresh-branch path.
   */
  reopenSucceeded?: {
    /**
     * Only a succeeded run that started at or after this time (epoch ms) is
     * reopened. The injected row's enqueue time: a run from before it belongs
     * to an earlier task that reused the key, so only a re-queue of the same
     * row can find a qualifying run.
     */
    notBefore: number;
    /**
     * When the operator last replied to the task (epoch ms). A run that
     * reported its goal as blocked before that is reopened under the same PR
     * rules: the reply answers the blocker.
     */
    repliedAt?: number;
    /**
     * State of the branch's PR/MR on the code host: `"open"` when any is
     * open, `"closed"` when all are merged or closed, `"none"` when the branch
     * has none. `undefined` means the state is unknown (unsupported code host,
     * lookup failure).
     */
    isChangeRequestOpen: (session: {
      branch: string;
      run: RunRecord;
    }) => ChangeRequestState | undefined | Promise<ChangeRequestState | undefined>;
  };
  /**
   * Optional PR/MR state probe for a `deferred` candidate, for tracker and
   * ad-hoc tasks alike. Consulted only when the run, or an earlier run on the
   * same branch, recorded a PR: a merged or closed PR finished the branch, so
   * the retry starts fresh. Any other answer (open, none, unknown) resumes,
   * because the deferred work may exist nowhere else.
   */
  deferredChangeRequest?: (session: {
    branch: string;
    run: RunRecord;
  }) => ChangeRequestState | undefined | Promise<ChangeRequestState | undefined>;
  /** Optional description of already-landed work (git log/diff). Never fatal. */
  describeLanded?: (session: {
    branch: string;
    run: RunRecord;
  }) => string | undefined | Promise<string | undefined>;
}

/** Whether a run status can be picked up. */
export function isPickupStatus(status: RunStatus): status is PickupRunStatus {
  return (PICKUP_STATUSES as readonly RunStatus[]).includes(status);
}

/** Implementation report and the status of the stage that recorded it. */
export interface RecordedImplementation {
  report?: string;
  status?: StageStatus;
}

/**
 * Extract the implementation report a run recorded, plus that stage's status.
 *
 * The pipeline stores the agent's `implementation-summary[-incomplete].md` as a
 * JSON `detail.report` on the `implementation` stage; the most recent such
 * stage wins. Malformed or truncated detail reads as "no report". The status
 * lets pickup tell a completed implementation apart from one that failed
 * before delivery.
 */
export function readImplementationStage(
  runStore: SessionPickupRunStore,
  runId: number,
): RecordedImplementation {
  let stages: ReturnType<SessionPickupRunStore["listStages"]>;
  try {
    stages = runStore.listStages(runId);
  } catch {
    return {};
  }
  let latestStatus: StageStatus | undefined;
  for (let i = stages.length - 1; i >= 0; i -= 1) {
    const stage = stages[i];
    if (stage.stage !== "implementation") {
      continue;
    }
    latestStatus ??= stage.status;
    if (!stage.detail) {
      continue;
    }
    try {
      const detail = JSON.parse(stage.detail) as { report?: unknown };
      if (typeof detail.report === "string" && detail.report.trim()) {
        return { report: detail.report, status: latestStatus };
      }
    } catch {
      // Truncated or non-JSON detail: treat as missing.
    }
  }
  return latestStatus === undefined ? {} : { status: latestStatus };
}

/**
 * Extract the implementation report a run recorded, if any.
 *
 * @param runStore - Run store holding the stage records
 * @param runId - Run to inspect
 */
export function readImplementationReport(
  runStore: SessionPickupRunStore,
  runId: number,
): string | undefined {
  return readImplementationStage(runStore, runId).report;
}

/** Whether a run belongs to the requested tracker/team/repository context. */
function matchesScope(run: RunRecord, scope: SessionPickupOptions["scope"] = {}): boolean {
  return (
    run.origin === (scope.origin ?? "task") &&
    run.tracker === scope.tracker &&
    run.team === scope.team &&
    run.repo === scope.repo &&
    run.automationId === scope.automationId
  );
}

/**
 * The latest run for `taskKey` in `scope`, regardless of status.
 *
 * Startup recovery needs the actual outcome even when no pickup is possible: a
 * run that finished `succeeded` before its row settled means the task is done,
 * not interrupted. Shares {@link findCandidateRun}'s scope rules so both
 * callers agree on which run is authoritative.
 */
export function latestScopedTaskRun(
  runStore: SessionPickupRunStore,
  taskKey: string,
  scope: SessionPickupOptions["scope"] = {},
): RunRecord | undefined {
  return runStore.listRuns({ taskKey }).find((run) => matchesScope(run, scope));
}

/** A selected candidate run, or why no run qualified. */
type CandidateRun = { kind: "found"; run: RunRecord } | { kind: "none"; reason: string };

/**
 * The run to pick up: the explicitly requested one, else the task's latest
 * attempt. Only the latest run's state is authoritative — a run that followed
 * a failure means the task moved on, so an older failed run is never resumed.
 * `excludeRunId` drops the current run (opened by the pipeline before
 * resolution) so the immediately preceding attempt wins.
 *
 * A pinned run gives way to a newer deferred run on the same branch: the
 * retry it was pinned for already ran and was interrupted by a usage limit.
 *
 * A pinned run (from {@link PICKUP_RUN_ID_ENV}) is only accepted when it belongs
 * to `taskKey`: a stale or mis-propagated pin must never let a task resume
 * another task's branch and inherit that task's implementation report.
 */
function findCandidateRun(
  runStore: SessionPickupRunStore,
  taskKey: string,
  runId?: number,
  excludeRunId?: number,
  scope: SessionPickupOptions["scope"] = {},
): CandidateRun {
  const inScope = (run: RunRecord) => matchesScope(run, scope);
  if (runId !== undefined) {
    const run = runStore.getRun(runId) ?? undefined;
    if (!run) {
      return { kind: "none", reason: "no prior attempt on record" };
    }
    if (run.taskKey !== taskKey) {
      return { kind: "none", reason: "pinned run belongs to another task" };
    }
    if (!inScope(run)) {
      return { kind: "none", reason: "pinned run belongs to another task context" };
    }
    return { kind: "found", run: newerDeferredRun(runStore, run, inScope) ?? run };
  }
  const runs = runStore.listRuns({ taskKey });
  const run = runs.find((candidate) => candidate.id !== excludeRunId && inScope(candidate));
  return run ? { kind: "found", run } : { kind: "none", reason: "no prior attempt on record" };
}

/** The latest settled run after `pinned`, when it is a deferral on the same branch. */
function newerDeferredRun(
  runStore: SessionPickupRunStore,
  pinned: RunRecord,
  inScope: (run: RunRecord) => boolean,
): RunRecord | undefined {
  const latest = runStore
    .listRuns({ taskKey: pinned.taskKey })
    .find((run) => run.status !== "in_progress" && inScope(run));
  if (!latest || latest.id <= pinned.id || latest.status !== "deferred") return undefined;
  return latest.branch && latest.branch === pinned.branch ? latest : undefined;
}

/** Steps a run is in before, or while, its feasibility check runs. */
const PRE_FEASIBILITY_STEPS = new Set(["prepare-branch", "prepare-prompt", "feasibility"]);

/** `detail.briefing` of a stage row, when it parses. */
function stageBriefing(detail: string | undefined): string | undefined {
  try {
    const parsed = JSON.parse(detail ?? "") as { briefing?: unknown };
    return typeof parsed.briefing === "string" && parsed.briefing.trim()
      ? parsed.briefing
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How far the deferred attempt ending in `run` got. Consecutive deferred runs
 * on the same branch are one attempt: a failover to the next harness can hit
 * its own limit before doing anything, and must not hide the earlier progress.
 */
function readDeferredProgress(
  runStore: SessionPickupRunStore,
  run: RunRecord,
  scope: SessionPickupOptions["scope"],
): DeferredProgress {
  const progress: DeferredProgress = { feasibilityDone: false };
  try {
    const earlier = runStore
      .listRuns({ taskKey: run.taskKey })
      .filter((candidate) => candidate.id < run.id && matchesScope(candidate, scope))
      .sort((a, b) => b.id - a.id);
    for (const attempt of [run, ...earlier]) {
      if (attempt.status !== "deferred" || attempt.branch !== run.branch) break;
      const stages = runStore.listStages(attempt.id);
      const implementation = stages.filter((stage) => stage.stage === "implementation").at(-1);
      if (
        stages.some((stage) => stage.stage === "feasibility" && stage.status === "succeeded") ||
        implementation ||
        (attempt.step !== undefined && !PRE_FEASIBILITY_STEPS.has(attempt.step))
      ) {
        progress.feasibilityDone = true;
      }
      if (!implementation) continue;
      // A failover can be limited too: keep walking for each harness's session.
      const session = interruptedAgentSession(stages);
      if (session) {
        const sessions = (progress.interruptedSessions ??= []);
        if (!sessions.some((newer) => newer.harness === session.harness)) {
          sessions.push({
            ...session,
            runStartedAt: attempt.startedAt,
            ...(attempt.taskDescription ? { taskDescription: attempt.taskDescription } : {}),
          });
        }
        continue;
      }
      // Otherwise the newest recorded implementation decides; an incomplete one is redone.
      if (!progress.interruptedSessions && implementation.status === "succeeded" && attempt.step) {
        const report = readImplementationStage(runStore, attempt.id).report;
        const briefing = stageBriefing(implementation.detail);
        progress.implementation = {
          runStartedAt: attempt.startedAt,
          step: attempt.step,
          ...(report ? { report } : {}),
          ...(briefing ? { briefing } : {}),
          ...(attempt.taskDescription ? { taskDescription: attempt.taskDescription } : {}),
        };
      }
      break;
    }
  } catch {
    // Unknown progress: the retry still resumes the branch and re-runs the stages.
  }
  return progress;
}

/**
 * Whether any run on `branch` left secret-looking files uncommitted when its
 * agent became unavailable (deferred, or failed once start attempts ran out).
 * Checked per branch, not per candidate run: a retry pinned to an older run
 * would otherwise still resume the branch. An unreadable store counts as yes.
 */
function branchWithholdsSecrets(
  runStore: SessionPickupRunStore,
  run: RunRecord,
  branch: string,
  scope: SessionPickupOptions["scope"],
): boolean {
  try {
    return runStore
      .listRuns({ taskKey: run.taskKey })
      .some(
        (attempt) =>
          attempt.branch?.trim() === branch &&
          matchesScope(attempt, scope) &&
          isWithheldSecretsReason(attempt.outcomeReason),
      );
  } catch {
    return true;
  }
}

/**
 * Whether a `succeeded` run may be reopened: the caller opted in and the run
 * started no earlier than the injected row it would be re-queued for.
 */
function mayReopenSucceeded(
  run: RunRecord,
  reopen: SessionPickupOptions["reopenSucceeded"],
): boolean {
  return run.status === "succeeded" && reopen !== undefined && run.startedAt >= reopen.notBefore;
}

/** Whether the operator replied after `run` reported its goal as blocked. */
function wasBlockerAnswered(
  run: RunRecord,
  reopen: SessionPickupOptions["reopenSucceeded"],
): boolean {
  return (
    reopen?.repliedAt !== undefined &&
    run.startedAt >= reopen.notBefore &&
    reopen.repliedAt >= run.startedAt
  );
}

/**
 * Why a reopened `succeeded` run's branch PR blocks resume, or `undefined`
 * when resume may proceed.
 *
 * A run that recorded a PR resumes only on a confirmed `open`: a merged or
 * closed PR means the branch is finished, and an unknown state (or no PR where
 * one was recorded) is not worth the risk of stacking new work on a merged
 * branch. A run that recorded no PR was pushed (or committed) without one, so
 * `none` or an unknown state lets the commit probe decide; only a PR someone
 * opened by hand and then merged or closed (`closed`) blocks it.
 */
async function prBlocksReopen(
  reopen: NonNullable<SessionPickupOptions["reopenSucceeded"]>,
  branch: string,
  run: RunRecord,
): Promise<string | undefined> {
  let state: ChangeRequestState | undefined;
  try {
    state = await reopen.isChangeRequestOpen({ branch, run });
  } catch {
    state = undefined;
  }
  if (!run.prUrl) {
    return state === "closed" ? `a PR for '${branch}' was already merged or closed` : undefined;
  }
  if (state === "open") return undefined;
  return state === "closed"
    ? `prior run's PR for '${branch}' is no longer open`
    : `could not confirm prior run's PR for '${branch}' is still open`;
}

/** Whether `run`, or an earlier run of the task on `branch`, recorded a PR. */
function branchRecordedPr(
  runStore: SessionPickupRunStore,
  run: RunRecord,
  branch: string,
  scope: SessionPickupOptions["scope"],
): boolean {
  if (run.prUrl) return true;
  try {
    return runStore
      .listRuns({ taskKey: run.taskKey })
      .some(
        (earlier) =>
          earlier.id < run.id &&
          !!earlier.prUrl &&
          earlier.branch?.trim() === branch &&
          matchesScope(earlier, scope),
      );
  } catch {
    // Unknown history: let the code host decide.
    return true;
  }
}

/** Why a deferred run's branch PR blocks resume, or `undefined`. */
async function prBlocksDeferred(
  options: SessionPickupOptions,
  branch: string,
  run: RunRecord,
): Promise<string | undefined> {
  const probe = options.deferredChangeRequest;
  if (!probe || !branchRecordedPr(options.runStore, run, branch, options.scope)) return undefined;
  let state: ChangeRequestState | undefined;
  try {
    state = await probe({ branch, run });
  } catch {
    state = undefined;
  }
  return state === "closed" ? `prior run's PR for '${branch}' is no longer open` : undefined;
}

/**
 * Whether resume needs proof of commits on the branch: whenever a probe can
 * answer, and without one when the report alone is not enough. A deferred run
 * is exempt, because its work may still be uncommitted, or not begun.
 */
/** Whether a failed run's uncommitted work was kept in a worktree. */
function isKeptFailedRun(run: RunRecord): boolean {
  return run.status === "failed" && run.workStatus === "kept";
}

function needsLandedCommits(
  status: SessionPickup["status"],
  implementation: RecordedImplementation,
  input: { hasProbe: boolean; reopening: boolean; keptWorktree?: boolean },
): boolean {
  if (status === "deferred") return false;
  // A failed run whose uncommitted work was kept in a worktree is also
  // resumable without a commit: the resume path stashes and restores that work
  // when it takes the branch over (#1057).
  if (status === "failed" && input.keptWorktree) return false;
  return (
    input.hasProbe ||
    input.reopening ||
    !implementation.report ||
    implementation.status === "failed"
  );
}

/** A run whose outcome allows a pickup; `reopening` ones resume only under the PR rules. */
type ClassifiedRun =
  | { kind: "candidate"; status: SessionPickup["status"]; reopening: boolean }
  | { kind: "fresh"; reason: string };

/** Whether the run's outcome allows a pickup, and as which status. */
function classifyCandidate(
  run: RunRecord,
  reopen: SessionPickupOptions["reopenSucceeded"],
): ClassifiedRun {
  if (run.status === "succeeded" && mayReopenSucceeded(run, reopen)) {
    return { kind: "candidate", status: "succeeded", reopening: true };
  }
  if (!isPickupStatus(run.status)) {
    return { kind: "fresh", reason: `prior run is ${run.status}` };
  }
  // An agent-reported `blocked` outcome escalates a run that otherwise
  // finished cleanly and delivered. The blocker is outside the code, so the
  // next attempt starts fresh, unless an operator's reply answered it.
  if (run.status === "escalated" && isBlockedOutcomeReason(run.outcomeReason)) {
    return wasBlockerAnswered(run, reopen)
      ? { kind: "candidate", status: run.status, reopening: true }
      : { kind: "fresh", reason: "prior run reported its goal as blocked" };
  }
  // The agent work is done; only its delivery (code host, token, config) failed.
  if (run.status === "failed" && isPrDeliveryFailedReason(run.outcomeReason)) {
    return { kind: "fresh", reason: "prior run failed only at PR creation" };
  }
  return { kind: "candidate", status: run.status, reopening: false };
}

/**
 * Reconstruct a resumable session from the run store, or explain why a fresh
 * run is required.
 *
 * Resume requires a terminal retriable run with a recorded branch that still
 * exists, plus landed commits when a commit probe is supplied (otherwise an
 * implementation report from a stage that did not fail). Everything else falls
 * back to a fresh run.
 */
export async function resolveSessionPickup(
  options: SessionPickupOptions,
): Promise<SessionPickupDecision> {
  const {
    runStore,
    taskKey,
    runId,
    excludeRunId,
    scope,
    branchExists,
    hasLandedCommits,
    reopenSucceeded,
    describeLanded,
  } = options;

  let candidate: CandidateRun;
  try {
    candidate = findCandidateRun(runStore, taskKey, runId, excludeRunId, scope);
  } catch {
    return { kind: "fresh", reason: "run store unavailable" };
  }

  if (candidate.kind === "none") {
    return { kind: "fresh", reason: candidate.reason };
  }
  const run = candidate.run;
  const outcome = classifyCandidate(run, reopenSucceeded);
  if (outcome.kind === "fresh") return outcome;
  const { status, reopening } = outcome;

  const branch = run.branch?.trim();
  if (!branch) {
    return { kind: "fresh", reason: "prior run recorded no branch" };
  }

  if (branchWithholdsSecrets(runStore, run, branch, scope)) {
    return {
      kind: "fresh",
      reason: `an earlier run left secret-looking files uncommitted on '${branch}'; it needs a human`,
    };
  }

  if (branchExists) {
    let exists: boolean;
    try {
      exists = await branchExists(branch);
    } catch {
      exists = false;
    }
    if (!exists) {
      return { kind: "fresh", reason: `branch '${branch}' no longer exists` };
    }
  }

  const prBlock =
    status === "deferred"
      ? await prBlocksDeferred(options, branch, run)
      : reopening && reopenSucceeded
        ? await prBlocksReopen(reopenSucceeded, branch, run)
        : undefined;
  if (prBlock) return { kind: "fresh", reason: prBlock };

  const implementation = readImplementationStage(runStore, run.id);
  const report = implementation.report;
  // A report proves the agent wrote a summary, not that the branch carries
  // delivered work. The stage is written as soon as the agent session ends,
  // before commit/verify/auto-review, so even a `succeeded` stage can be
  // followed by a hard crash or SIGTERM during delivery that leaves the branch
  // empty. A supplied commit probe is therefore authoritative for every
  // status; without one, a failed stage (incomplete handoff or a delivery halt
  // after the early success record) still requires commits ahead of the base.
  if (
    needsLandedCommits(status, implementation, {
      hasProbe: !!hasLandedCommits,
      reopening,
      keptWorktree: isKeptFailedRun(run),
    })
  ) {
    let landedCommits = false;
    if (hasLandedCommits) {
      try {
        landedCommits = await hasLandedCommits({ branch, run });
      } catch {
        landedCommits = false;
      }
    }
    if (!landedCommits) {
      return {
        kind: "fresh",
        reason: hasLandedCommits
          ? `branch '${branch}' has no commits to resume`
          : report
            ? `branch '${branch}' has no verifiable commits to resume`
            : "prior run recorded no implementation report",
      };
    }
  }

  let landed: string | undefined;
  if (describeLanded) {
    try {
      landed = await describeLanded({ branch, run });
    } catch {
      landed = undefined;
    }
  }

  return {
    kind: "resume",
    session: {
      runId: run.id,
      taskKey: run.taskKey ?? taskKey,
      status,
      branch,
      attempt: run.attempt,
      report,
      landed,
      prUrl: run.prUrl,
      outcomeReason: run.outcomeReason,
      repo: run.repo,
      team: run.team,
      ...(status === "deferred" ? { deferred: readDeferredProgress(runStore, run, scope) } : {}),
    },
  };
}
