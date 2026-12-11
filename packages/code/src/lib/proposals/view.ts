/**
 * Public view of a proposal for `worker proposals --json` and MCP responses.
 *
 * A config proposal's stored text has inline secrets restored, so the view
 * carries only its redacted diff and base hash, never the text. A prompt
 * proposal is shown the same way: by its diff.
 */

import { isStaleApplying } from "../state/proposals";
import type { Proposal, ProposalResult } from "../state/proposals";

export interface ProposalView {
  id: string;
  kind: Proposal["kind"];
  status: Proposal["status"];
  createdAt: string;
  updatedAt: string;
  rationale?: string;
  appliedAt?: string;
  discardedAt?: string;
  lastError?: string;
  result?: ProposalResult;
  /** What happened to it: see {@link ProposalOutcome}. */
  outcome: ProposalOutcome;
  /** Kind-specific details (config: baseHash and diff; task; automation). */
  details: Record<string, unknown>;
}

function iso(ms: number | undefined): string | undefined {
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

function detailsOf(proposal: Proposal): Record<string, unknown> {
  switch (proposal.kind) {
    case "workspace_config":
      return { baseHash: proposal.payload.baseHash, diff: proposal.payload.diff };
    case "task":
      return { ...proposal.payload };
    case "run_automation":
      return { ...proposal.payload };
    case "pr_feedback":
      return { ...proposal.payload };
    case "automation_prompt": {
      const { text: _text, ...details } = proposal.payload;
      return details;
    }
  }
}

/** One-line description of what a proposal would do. */
export function describeProposal(proposal: Proposal): string {
  switch (proposal.kind) {
    case "workspace_config":
      return "Change workspace.toml";
    case "task":
      return `Add task "${proposal.payload.title}" for repo "${proposal.payload.repo}"`;
    case "run_automation":
      return `Run automation "${proposal.payload.automationId}" now`;
    case "pr_feedback":
      return `Ask DevIntern for changes on ${proposal.payload.slug}#${proposal.payload.prNumber}`;
    case "automation_prompt":
      return `Change ${proposal.payload.path} (used by ${proposal.payload.automationIds.join(", ")})`;
  }
}

export function toProposalView(proposal: Proposal): ProposalView {
  return {
    id: proposal.id,
    kind: proposal.kind,
    status: proposal.status,
    createdAt: new Date(proposal.createdAt).toISOString(),
    updatedAt: new Date(proposal.updatedAt).toISOString(),
    rationale: proposal.rationale,
    appliedAt: iso(proposal.appliedAt),
    discardedAt: iso(proposal.discardedAt),
    lastError: proposal.lastError,
    result: proposal.result,
    outcome: toProposalOutcome(proposal),
    details: detailsOf(proposal),
  };
}

/**
 * What happened to a proposal, for an agent following up. `state` refines the
 * stored status: `failed` is a pending proposal whose last apply attempt
 * errored (it stays pending and can be retried), `stale` an `applying` claim
 * whose process died. Fields are set only when the store recorded them.
 */
export interface ProposalOutcome {
  state: Proposal["status"] | "failed" | "stale";
  decidedAt?: string;
  decidedBy?: string;
  /** Task proposals: the key of the enqueued task. */
  taskKey?: string;
  /** Automation proposals: the started run's id, when the apply recorded one. */
  runId?: number;
  /** Config proposals: hash of the written workspace.toml. */
  configHash?: string;
  /** Config proposals: how the running worker took the write (applied, rejected, ...). */
  reload?: string;
  /** Why the last apply attempt failed (e.g. a baseHash conflict). */
  error?: string;
  summary?: string;
}

function outcomeState(proposal: Proposal): ProposalOutcome["state"] {
  if (isStaleApplying(proposal)) return "stale";
  if (proposal.status === "pending" && proposal.lastError) return "failed";
  return proposal.status;
}

/** The outcome of `proposal` (see {@link ProposalOutcome}). */
export function toProposalOutcome(proposal: Proposal): ProposalOutcome {
  const detail = proposal.result?.detail ?? {};
  const text = (key: string) => (typeof detail[key] === "string" ? detail[key] : undefined);
  const runId = typeof detail.runId === "number" ? detail.runId : undefined;
  const outcome: ProposalOutcome = {
    state: outcomeState(proposal),
    decidedAt: iso(proposal.appliedAt ?? proposal.discardedAt),
    decidedBy: proposal.actor,
    error: proposal.lastError,
    summary: proposal.result?.summary,
  };
  if (proposal.kind === "task") outcome.taskKey = text("taskKey");
  if (proposal.kind === "run_automation") outcome.runId = runId;
  if (proposal.kind === "workspace_config") {
    outcome.configHash = text("hash");
    outcome.reload = text("reload");
  }
  return Object.fromEntries(
    Object.entries(outcome).filter(([, value]) => value !== undefined),
  ) as unknown as ProposalOutcome;
}
