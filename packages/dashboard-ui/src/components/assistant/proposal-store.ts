/**
 * Shared state of the proposal cards in one chat: each proposal's outcome,
 * kept above the message list so a card that re-renders while the reply
 * streams (or after a re-mount) still shows its result and stays inert.
 */

import { createContext, useContext } from "react";

import type { ProposalOutcome } from "@/lib/assistant-api";
import type { Proposal } from "@/lib/assistant-proposals";

export interface ProposalStore {
  outcomes: Readonly<Record<string, ProposalOutcome>>;
  record: (proposalId: string, outcome: ProposalOutcome) => void;
  /** Called after an apply that reached the server, to tell the agent. */
  onApplied: (proposal: Proposal, outcome: ProposalOutcome) => void;
}

const noop: ProposalStore = { outcomes: {}, record: () => {}, onApplied: () => {} };

export const ProposalStoreContext = createContext<ProposalStore>(noop);

export function useProposalStore(): ProposalStore {
  return useContext(ProposalStoreContext);
}

/** Whether the card is settled: anything but a failed request ends it. */
export function isSettled(outcome: ProposalOutcome | undefined): boolean {
  return outcome !== undefined && outcome.status !== "error";
}

/**
 * The short user message sent back after an apply, so the agent can
 * continue, e.g. "Applied proposal cfg-1: applied". Rejections and
 * conflicts carry the server's message.
 */
export function appliedFollowUp(proposalId: string, outcome: ProposalOutcome): string | null {
  if (outcome.status === "error" || outcome.status === "discarded") return null;
  const head = `Applied proposal ${proposalId}: ${outcome.status}`;
  const needsMessage = outcome.status === "rejected" || outcome.status === "conflict";
  return needsMessage && outcome.message ? `${head} (${outcome.message})` : head;
}

/** Task key from an `enqueued` outcome's detail, when the server sent one. */
export function enqueuedTaskKey(outcome: ProposalOutcome): string | null {
  if (outcome.status !== "enqueued") return null;
  const detail = outcome.detail;
  if (typeof detail === "object" && detail !== null && "taskKey" in detail) {
    const key = (detail as { taskKey: unknown }).taskKey;
    return typeof key === "string" && key !== "" ? key : null;
  }
  return null;
}
