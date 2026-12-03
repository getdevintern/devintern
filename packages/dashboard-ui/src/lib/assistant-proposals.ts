/**
 * Proposal tool parts the assistant sends (`tool-propose*`), parsed into the
 * cards' domain types. A part becomes a card once its input is complete
 * (`state` past `input-streaming`) and has every field the card needs.
 */

/** Tool part types of the proposal tools, from the shared contract. */
export const PROPOSAL_PART_TYPES = {
  config: "tool-proposeConfigChange",
  task: "tool-proposeTask",
  runAutomation: "tool-proposeRunAutomation",
  prFeedback: "tool-proposePrFeedback",
} as const;

interface ProposalBase {
  proposalId: string;
  rationale: string;
  /** Tool call id, stable across re-renders of the streaming message. */
  toolCallId: string;
}

export interface ConfigChangeProposal extends ProposalBase {
  kind: "config";
  diff: string;
  baseHash: string;
}

export interface TaskProposal extends ProposalBase {
  kind: "task";
  repo: string;
  title: string;
  body: string;
}

export interface RunAutomationProposal extends ProposalBase {
  kind: "runAutomation";
  automationId: string;
}

/** A comment asking DevIntern to change one of its PRs (editable before it is posted). */
export interface PrFeedbackProposal extends ProposalBase {
  kind: "prFeedback";
  repo: string;
  prNumber: number;
  prUrl: string;
  body: string;
}

export type Proposal =
  | ConfigChangeProposal
  | TaskProposal
  | RunAutomationProposal
  | PrFeedbackProposal;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings<K extends string>(
  input: Record<string, unknown>,
  keys: readonly K[],
): Record<K, string> | null {
  const out = {} as Record<K, string>;
  for (const key of keys) {
    const value = input[key];
    if (typeof value !== "string") return null;
    out[key] = value;
  }
  return out;
}

/** Whether a part type is one of the proposal tools. */
export function isProposalPartType(type: string): boolean {
  return Object.values(PROPOSAL_PART_TYPES).some((known) => known === type);
}

/**
 * The proposal a tool part carries, or null while its input is still
 * streaming or when the input is malformed.
 *
 * @param part - A `UIMessage` part (any shape)
 */
export function parseProposalPart(part: unknown): Proposal | null {
  if (!isRecord(part) || typeof part.type !== "string") return null;
  if (part.state === "input-streaming" || !isRecord(part.input)) return null;
  const toolCallId = typeof part.toolCallId === "string" ? part.toolCallId : "";
  const base = strings(part.input, ["proposalId", "rationale"]);
  if (!base || base.proposalId === "") return null;
  const common = { ...base, toolCallId };
  switch (part.type) {
    case PROPOSAL_PART_TYPES.config: {
      const fields = strings(part.input, ["diff", "baseHash"]);
      return fields ? { kind: "config", ...common, ...fields } : null;
    }
    case PROPOSAL_PART_TYPES.task: {
      const fields = strings(part.input, ["repo", "title", "body"]);
      return fields ? { kind: "task", ...common, ...fields } : null;
    }
    case PROPOSAL_PART_TYPES.runAutomation: {
      const fields = strings(part.input, ["automationId"]);
      return fields ? { kind: "runAutomation", ...common, ...fields } : null;
    }
    case PROPOSAL_PART_TYPES.prFeedback: {
      const fields = strings(part.input, ["repo", "prUrl", "body"]);
      const prNumber = part.input.prNumber;
      if (!fields || typeof prNumber !== "number") return null;
      return { kind: "prFeedback", ...common, ...fields, prNumber };
    }
    default:
      return null;
  }
}
