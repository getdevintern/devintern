/**
 * Human-side apply and discard of assistant proposals. Deliberately not
 * exposed as MCP tools: the assistant proposes, a person decides.
 *
 * Each kind goes through the path a person would use by hand:
 * - `workspace_config`: conflict-checked atomic write of `workspace.toml`
 *   (see `apply-config.ts`), then the worker's live reload.
 * - `task`: `devintern worker add` (`runWorkerAdd`, the injected-enqueue path).
 * - `run_automation`: the dashboard's Run now (`handleRunAutomation`).
 * - `pr_feedback`: the worker's PR feedback pipeline, with an optional plain PR
 *   comment (see `pr-feedback.ts`).
 * - `automation_prompt`: conflict-checked atomic write of the automation's
 *   prompt file under `prompts/` (see `automation-prompt.ts`).
 */

import { isStaleApplying, STALE_APPLY_MS } from "../state/proposals";
import type {
  PrFeedbackProposalPayload,
  Proposal,
  ProposalStore,
  TaskProposalPayload,
} from "../state/proposals";
import { resolveDashboardHistoryDbPath } from "../observability/dashboard-db";
import { delegationConflict } from "../observability/dashboard-run-suggestions";
import { markSuggestionDelegated } from "../state/run-suggestions";
import { MAX_INJECTED_BODY_CHARS } from "../workspace/injected-enqueue";
import { workspaceConfigPath } from "../workspace/paths";
import { applyWorkspaceConfigProposal } from "./apply-config";
import { applyAutomationPromptProposal } from "./automation-prompt";
import type { ApplyStepResult, ConfigApplyOptions } from "./apply-config";
import { dispatchPrFeedback, MAX_PR_FEEDBACK_CHARS } from "./pr-feedback";
import type { DispatchPrFeedbackDeps, DispatchPrFeedbackRequest } from "./pr-feedback";
import { triggerAutomationViaWorkerDashboard } from "./worker-dashboard-trigger";
import type { AutomationTriggerOutcome } from "./worker-dashboard-trigger";

export interface ApplyDeps {
  workspaceDir: string;
  store: ProposalStore;
  /** Enqueue like `worker add`; defaults to {@link enqueueTaskLikeWorkerAdd}. */
  enqueueTask?: (
    workspaceDir: string,
    payload: TaskProposalPayload,
    proposalId: string,
    actor?: string,
  ) => Promise<ApplyStepResult>;
  /**
   * Start an automation like the dashboard's Run now. Defaults to the
   * running worker's dashboard route; the dashboard itself passes
   * `handleRunAutomation` with its own data.
   */
  runAutomation?: (automationId: string, actor?: string) => Promise<AutomationTriggerOutcome>;
  config?: ConfigApplyOptions;
  /** Run-history database holding `run_suggestions` (default: the shared queue DB). */
  historyDbPath?: string;
  /**
   * Send PR feedback to the worker (the dashboard passes its worker's
   * dispatcher; without one a PR feedback proposal cannot be applied).
   */
  dispatchPrFeedback?: DispatchPrFeedbackDeps["dispatch"];
  /** Replaces the whole PR feedback step (tests). */
  prFeedbackStep?: (
    workspaceDir: string,
    payload: PrFeedbackProposalPayload,
    request: DispatchPrFeedbackRequest,
  ) => Promise<ApplyStepResult>;
}

/** Who applies, and a person's edits to a task proposal before it is delegated. */
export interface ApplyRequest {
  /** Recorded on the proposal and on the task it queues (default `cli`). */
  actor?: string;
  /** Replacement title and body for a `task` proposal (ignored for other kinds). */
  taskEdits?: { title: string; body: string };
  /** Replacement text (and the comment switch) for a `pr_feedback` proposal. */
  commentEdits?: { body: string; alsoPostComment?: boolean };
  /** Page chat the proposal was made in, recorded as the run's origin. */
  chatId?: string;
}

export type ApplyOutcome =
  | { ok: true; proposal: Proposal }
  | { ok: false; code: "not_found" | "not_pending" | "conflict" | "failed"; error: string };

/**
 * Enqueue a task proposal through `devintern worker add`, with the proposal
 * id as the default idempotency key so a repeated apply cannot enqueue twice.
 */
export async function enqueueTaskLikeWorkerAdd(
  workspaceDir: string,
  payload: TaskProposalPayload,
  proposalId: string,
  actor?: string,
): Promise<ApplyStepResult> {
  const { runWorkerAdd } = await import("../workspace/add-command");
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runWorkerAdd(
    [
      "--workspace",
      workspaceConfigPath(workspaceDir),
      "--repo",
      payload.repo,
      "--title",
      payload.title,
      "--body-file",
      "-",
      "--idempotency-key",
      payload.idempotencyKey ?? `proposal:${proposalId}`,
      ...(payload.parentRunId === undefined ? [] : ["--parent-run", String(payload.parentRunId)]),
      "--json",
    ],
    {
      readStdin: () => payload.body,
      ...(actor ? { actor } : {}),
      log: (message) => stdout.push(message),
      error: (message) => stderr.push(message),
    },
  );
  if (code !== 0) {
    return { ok: false, error: stderr.join("\n").trim() || `worker add exited ${code}` };
  }
  let detail: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(stdout.at(-1) ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      detail = { ...parsed };
    }
  } catch {
    detail = {};
  }
  const taskKey = typeof detail.taskKey === "string" ? detail.taskKey : "the task";
  const summary =
    detail.deduplicated === true
      ? `Already queued as ${taskKey}; nothing new was enqueued.`
      : `Enqueued ${taskKey} for repo "${payload.repo}".`;
  return { ok: true, result: { summary, detail } };
}

async function runAutomationStep(
  deps: ApplyDeps,
  automationId: string,
  actor: string | undefined,
): Promise<ApplyStepResult> {
  const trigger =
    deps.runAutomation ??
    ((id: string) => triggerAutomationViaWorkerDashboard(deps.workspaceDir, id));
  const outcome = await trigger(automationId, actor);
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return {
    ok: true,
    result: {
      summary: `Started a manual run of automation "${automationId}".`,
      detail: { automationId },
    },
  };
}

/** The task payload with a person's edits applied, or why the edits are invalid. */
function editedTaskPayload(
  payload: TaskProposalPayload,
  edits: ApplyRequest["taskEdits"],
): TaskProposalPayload | { error: string } {
  if (!edits) return payload;
  const title = edits.title.trim();
  if (!title) return { error: "The task title must not be empty." };
  if (title.length > 200) return { error: "The task title must be at most 200 characters." };
  if (edits.body.length > MAX_INJECTED_BODY_CHARS) {
    return {
      error: `The task description is too large (${edits.body.length} chars; maximum ${MAX_INJECTED_BODY_CHARS}).`,
    };
  }
  return { ...payload, title, body: edits.body };
}

/** The PR feedback payload with a person's edited request, or why the edit is invalid. */
function editedFeedbackPayload(
  payload: PrFeedbackProposalPayload,
  edits: ApplyRequest["commentEdits"],
): PrFeedbackProposalPayload | { error: string } {
  if (!edits) return payload;
  const body = edits.body.trim();
  if (!body) return { error: "The request must not be empty." };
  if (body.length > MAX_PR_FEEDBACK_CHARS) {
    return {
      error: `The request is too large (${body.length} chars; maximum ${MAX_PR_FEEDBACK_CHARS}).`,
    };
  }
  return {
    ...payload,
    body,
    ...(edits.alsoPostComment !== undefined ? { alsoPostComment: edits.alsoPostComment } : {}),
  };
}

/**
 * Enqueue the task, then mark the run suggestion it delegates (if any). The
 * task exists by then, so a failure to mark is logged and never fails the apply.
 */
async function enqueueAndMarkSuggestion(
  deps: ApplyDeps,
  payload: TaskProposalPayload,
  proposalId: string,
  actor: string | undefined,
): Promise<ApplyStepResult> {
  // Same gate as `POST /api/tasks`: a missing, non-task, dismissed, or already
  // delegated suggestion must not be enqueued and then marked delegated.
  if (payload.parentRunId !== undefined && payload.suggestionId) {
    const conflict = delegationConflict(
      deps.historyDbPath ?? resolveDashboardHistoryDbPath(),
      payload.parentRunId,
      payload.suggestionId,
    );
    if (conflict) {
      const message = (conflict.body as { error?: unknown }).error;
      return {
        ok: false,
        error: typeof message === "string" ? message : "suggestion cannot be delegated",
      };
    }
  }
  const step = await (deps.enqueueTask ?? enqueueTaskLikeWorkerAdd)(
    deps.workspaceDir,
    payload,
    proposalId,
    actor,
  );
  const taskKey = step.ok ? step.result.detail?.taskKey : undefined;
  if (typeof taskKey === "string" && payload.parentRunId !== undefined && payload.suggestionId) {
    try {
      markSuggestionDelegated(deps.historyDbPath ?? resolveDashboardHistoryDbPath(), {
        runId: payload.parentRunId,
        suggestionId: payload.suggestionId,
        taskKey,
        actor: actor ?? "cli",
      });
    } catch (error) {
      console.warn(
        `⚠️  Could not mark suggestion ${payload.suggestionId} delegated: ${(error as Error).message}`,
      );
    }
  }
  return step;
}

function applyStep(
  deps: ApplyDeps,
  proposal: Proposal,
  request: ApplyRequest,
): Promise<ApplyStepResult> {
  switch (proposal.kind) {
    case "workspace_config":
      return applyWorkspaceConfigProposal(deps.workspaceDir, proposal.payload, deps.config);
    case "task": {
      const payload = editedTaskPayload(proposal.payload, request.taskEdits);
      if ("error" in payload) return Promise.resolve({ ok: false, error: payload.error });
      return enqueueAndMarkSuggestion(deps, payload, proposal.id, request.actor);
    }
    case "run_automation":
      return runAutomationStep(deps, proposal.payload.automationId, request.actor);
    case "automation_prompt":
      return Promise.resolve(applyAutomationPromptProposal(deps.workspaceDir, proposal.payload));
    case "pr_feedback": {
      const payload = editedFeedbackPayload(proposal.payload, request.commentEdits);
      if ("error" in payload) return Promise.resolve({ ok: false, error: payload.error });
      // Keep the text that is about to be sent, so the card, `proposals show`
      // and a retry after an interrupted apply all see the edited request.
      if (payload !== proposal.payload) deps.store.updateClaimedPayload(proposal.id, payload);
      const feedback = {
        proposalId: proposal.id,
        ...(request.actor ? { actor: request.actor } : {}),
        ...(request.chatId ? { chatId: request.chatId } : {}),
      };
      return (
        deps.prFeedbackStep ??
        ((dir, data, req) =>
          dispatchPrFeedback(dir, data, req, { dispatch: deps.dispatchPrFeedback }))
      )(deps.workspaceDir, payload, feedback);
    }
  }
}

/** Why a non-pending proposal cannot be applied or discarded right now. */
function notPendingError(proposal: Proposal, verb: "applied" | "discarded"): string {
  if (proposal.status === "applying") {
    const minutes = Math.round(STALE_APPLY_MS / 60_000);
    return (
      `Proposal ${proposal.id} is being applied (claimed ${new Date(proposal.updatedAt).toISOString()}). ` +
      `If that apply was interrupted, it can be ${verb} once the claim is ${minutes} minutes old.`
    );
  }
  return `Proposal ${proposal.id} is ${proposal.status}; only a pending proposal can be ${verb}.`;
}

function notPending(proposal: Proposal): ApplyOutcome {
  return { ok: false, code: "not_pending", error: notPendingError(proposal, "applied") };
}

/**
 * Apply a pending proposal once. A failed apply that changed nothing leaves
 * it pending (with the error recorded); a second apply of an applied one is
 * refused. A proposal stuck `applying` by an interrupted apply is retried
 * once its claim is stale: a config proposal whose text is already on disk is
 * recorded as applied, a task is deduplicated by its idempotency key, and PR
 * feedback reuses the comment carrying the proposal's marker (looked up on
 * every apply, so a post whose response was lost is not repeated either) and
 * is dispatched at most once per worker.
 */
export async function applyProposal(
  deps: ApplyDeps,
  id: string,
  request: ApplyRequest = {},
): Promise<ApplyOutcome> {
  const proposal = deps.store.get(id);
  if (!proposal) return { ok: false, code: "not_found", error: `No proposal ${id}.` };
  const claimable = proposal.status === "pending" || isStaleApplying(proposal);
  if (!claimable || !deps.store.claim(id)) return notPending(deps.store.get(id) ?? proposal);
  let step: ApplyStepResult;
  try {
    step = await applyStep(deps, proposal, request);
  } catch (error) {
    step = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!step.ok) {
    deps.store.release(id, step.error);
    return { ok: false, code: step.conflict ? "conflict" : "failed", error: step.error };
  }
  deps.store.markApplied(id, step.result, Date.now(), request.actor ?? "cli");
  const applied = deps.store.get(id);
  return applied
    ? { ok: true, proposal: applied }
    : { ok: false, code: "not_found", error: `No proposal ${id}.` };
}

/** Discard a pending proposal (kept as history). */
export function discardProposal(
  store: ProposalStore,
  id: string,
  actor: string = "cli",
): ApplyOutcome {
  const proposal = store.get(id);
  if (!proposal) return { ok: false, code: "not_found", error: `No proposal ${id}.` };
  if (!store.discard(id, Date.now(), actor)) {
    return {
      ok: false,
      code: "not_pending",
      error: notPendingError(store.get(id) ?? proposal, "discarded"),
    };
  }
  const discarded = store.get(id);
  return discarded
    ? { ok: true, proposal: discarded }
    : { ok: false, code: "not_found", error: `No proposal ${id}.` };
}
