/**
 * Human-side apply and discard of assistant proposals. Deliberately not
 * exposed as MCP tools: the assistant proposes, a person decides.
 *
 * Each kind goes through the path a person would use by hand:
 * - `workspace_config`: conflict-checked atomic write of `workspace.toml`
 *   (see `apply-config.ts`), then the worker's live reload.
 * - `task`: `devintern worker add` (`runWorkerAdd`, the injected-enqueue path).
 * - `run_automation`: the dashboard's Run now (`handleRunAutomation`).
 */

import { isStaleApplying, STALE_APPLY_MS } from "../state/proposals";
import type { Proposal, ProposalStore, TaskProposalPayload } from "../state/proposals";
import { workspaceConfigPath } from "../workspace/paths";
import { applyWorkspaceConfigProposal } from "./apply-config";
import type { ApplyStepResult, ConfigApplyOptions } from "./apply-config";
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
  ) => Promise<ApplyStepResult>;
  /**
   * Start an automation like the dashboard's Run now. Defaults to the
   * running worker's dashboard route; the dashboard itself passes
   * `handleRunAutomation` with its own data.
   */
  runAutomation?: (automationId: string) => Promise<AutomationTriggerOutcome>;
  config?: ConfigApplyOptions;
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
      "--json",
    ],
    {
      readStdin: () => payload.body,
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

async function runAutomationStep(deps: ApplyDeps, automationId: string): Promise<ApplyStepResult> {
  const trigger =
    deps.runAutomation ??
    ((id: string) => triggerAutomationViaWorkerDashboard(deps.workspaceDir, id));
  const outcome = await trigger(automationId);
  if (!outcome.ok) return { ok: false, error: outcome.error };
  return {
    ok: true,
    result: {
      summary: `Started a manual run of automation "${automationId}".`,
      detail: { automationId },
    },
  };
}

function applyStep(deps: ApplyDeps, proposal: Proposal): Promise<ApplyStepResult> {
  switch (proposal.kind) {
    case "workspace_config":
      return applyWorkspaceConfigProposal(deps.workspaceDir, proposal.payload, deps.config);
    case "task":
      return (deps.enqueueTask ?? enqueueTaskLikeWorkerAdd)(
        deps.workspaceDir,
        proposal.payload,
        proposal.id,
      );
    case "run_automation":
      return runAutomationStep(deps, proposal.payload.automationId);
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
 * recorded as applied, a task is deduplicated by its idempotency key.
 */
export async function applyProposal(deps: ApplyDeps, id: string): Promise<ApplyOutcome> {
  const proposal = deps.store.get(id);
  if (!proposal) return { ok: false, code: "not_found", error: `No proposal ${id}.` };
  const claimable = proposal.status === "pending" || isStaleApplying(proposal);
  if (!claimable || !deps.store.claim(id)) return notPending(deps.store.get(id) ?? proposal);
  let step: ApplyStepResult;
  try {
    step = await applyStep(deps, proposal);
  } catch (error) {
    step = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!step.ok) {
    deps.store.release(id, step.error);
    return { ok: false, code: step.conflict ? "conflict" : "failed", error: step.error };
  }
  deps.store.markApplied(id, step.result);
  const applied = deps.store.get(id);
  return applied
    ? { ok: true, proposal: applied }
    : { ok: false, code: "not_found", error: `No proposal ${id}.` };
}

/** Discard a pending proposal (kept as history). */
export function discardProposal(store: ProposalStore, id: string): ApplyOutcome {
  const proposal = store.get(id);
  if (!proposal) return { ok: false, code: "not_found", error: `No proposal ${id}.` };
  if (!store.discard(id)) {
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
