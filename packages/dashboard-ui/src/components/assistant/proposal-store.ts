/**
 * Shared state of the proposal cards in one chat: each proposal's outcome,
 * kept above the message list so a card that re-renders while the reply
 * streams (or after a re-mount) still shows its result and stays inert.
 */

import { createContext, useContext } from "react";
import type { UIMessage } from "ai";

import { parseProposalOutcome } from "@/lib/assistant-api";
import type { ProposalOutcome } from "@/lib/assistant-api";
import { isProposalPartType } from "@/lib/assistant-proposals";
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

/** Whether the card is settled: anything but a failed request or a refused apply ends it. */
export function isSettled(outcome: ProposalOutcome | undefined): boolean {
  return outcome !== undefined && outcome.status !== "error" && outcome.status !== "failed";
}

/**
 * The short user message sent back after an apply, so the agent can
 * continue, e.g. "Applied proposal cfg-1: applied". Rejections and
 * conflicts carry the server's message.
 */
export function appliedFollowUp(proposalId: string, outcome: ProposalOutcome): string | null {
  if (outcome.status === "error" || outcome.status === "failed" || outcome.status === "discarded") {
    return null;
  }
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

const FOLLOW_UP =
  /^Applied proposal (.+?): (applied|rejected|conflict|enqueued|started|posted)(?: \((.*)\))?$/s;

/** The outcome an {@link appliedFollowUp} message records, or null for any other text. */
export function parseAppliedFollowUp(
  text: string,
): { proposalId: string; outcome: ProposalOutcome } | null {
  const match = FOLLOW_UP.exec(text.trim());
  if (!match) return null;
  const [, proposalId, status, message] = match;
  return {
    proposalId: proposalId as string,
    outcome: {
      status: status as Exclude<ProposalOutcome["status"], "discarded" | "error" | "failed">,
      message: message ?? "",
    },
  };
}

/**
 * Outcomes already recorded in a chat's messages, so a reloaded or reopened
 * chat does not offer to apply a proposal a second time. Two sources: the
 * proposal tool part's own `output` when the server wrote the outcome there
 * (the only record of a discard), and the "Applied proposal <id>: <status>"
 * follow-up the drawer sent after an apply.
 */
export function outcomesFromMessages(
  messages: readonly UIMessage[],
): Record<string, ProposalOutcome> {
  const found: Record<string, ProposalOutcome> = {};
  for (const message of messages) {
    for (const part of message.parts) {
      if (message.role === "user" && part.type === "text") {
        const followUp = parseAppliedFollowUp(part.text);
        if (followUp) found[followUp.proposalId] = followUp.outcome;
      } else if (
        isProposalPartType(part.type) &&
        "state" in part &&
        part.state === "output-available"
      ) {
        const input =
          "input" in part ? (part.input as { proposalId?: unknown } | undefined) : undefined;
        const outcome = parseProposalOutcome("output" in part ? part.output : undefined);
        if (outcome && typeof input?.proposalId === "string") found[input.proposalId] = outcome;
      }
    }
  }
  return found;
}
