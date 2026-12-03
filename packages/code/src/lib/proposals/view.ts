/**
 * Public view of a proposal for `worker proposals --json` and MCP responses.
 *
 * A config proposal's stored text has inline secrets restored, so the view
 * carries only its redacted diff and base hash, never the text.
 */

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
    details: detailsOf(proposal),
  };
}
