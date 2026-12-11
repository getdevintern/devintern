/**
 * Turns the agent's `devintern` MCP proposal calls into the typed proposal
 * parts the dashboard renders as cards (`tool-proposeConfigChange`,
 * `tool-proposeTask`, `tool-proposeRunAutomation`, `tool-proposePrFeedback`,
 * `tool-proposeAutomationPrompt`).
 *
 * A proposal call's part is held back until its result arrives: only a
 * successful result carries the proposal id. The part's input is then built
 * from the stored proposal, not from the agent's arguments or the tool
 * output, so the card shows exactly what Apply will do. A failed call (a
 * validation error) stays a generic `dynamic-tool` part with its error, so
 * the agent sees the error and fixes the proposal.
 */

import type { PlanView } from "../plans/plan-view";
import type { Proposal } from "../state/proposals";
import type { MappedToolCall, ToolCall, ToolPartMapper } from "./ui-stream";

/** MCP server name the assistant's turns are given (`mcp__<name>__<tool>`). */
export const DEVINTERN_MCP_SERVER = "devintern";

/** Typed part name (without `tool-`) of each proposal tool. */
const PROPOSAL_TOOLS: Readonly<Record<string, Proposal["kind"]>> = {
  [`mcp__${DEVINTERN_MCP_SERVER}__propose_workspace_change`]: "workspace_config",
  [`mcp__${DEVINTERN_MCP_SERVER}__propose_task`]: "task",
  [`mcp__${DEVINTERN_MCP_SERVER}__propose_run_automation`]: "run_automation",
  [`mcp__${DEVINTERN_MCP_SERVER}__propose_pr_feedback`]: "pr_feedback",
  [`mcp__${DEVINTERN_MCP_SERVER}__propose_automation_prompt_change`]: "automation_prompt",
};

/** The UI tool name (`tool-<name>` part) of each proposal kind. */
export const PROPOSAL_PART_TOOL_NAMES: Readonly<Record<Proposal["kind"], string>> = {
  workspace_config: "proposeConfigChange",
  task: "proposeTask",
  run_automation: "proposeRunAutomation",
  pr_feedback: "proposePrFeedback",
  automation_prompt: "proposeAutomationPrompt",
};

/** The `devintern` MCP tool that stores a plan; its call becomes a `tool-proposePlan` part. */
const PROPOSE_PLAN_TOOL = `mcp__${DEVINTERN_MCP_SERVER}__propose_plan`;

/** UI tool name (`tool-proposePlan` part) of the plan card. */
export const PLAN_PART_TOOL_NAME = "proposePlan";

/** Whether `toolName` is one of the `devintern` MCP proposal tools. */
export function isProposalTool(toolName: string): boolean {
  return Object.hasOwn(PROPOSAL_TOOLS, toolName) || toolName === PROPOSE_PLAN_TOOL;
}

/** The plan id of a successful `propose_plan` result, or null. */
function planIdFromToolOutput(output: unknown): string | null {
  const document = proposalToolDocument(output);
  if (!document || document.ok !== true) return null;
  return typeof document.planId === "string" && document.planId !== "" ? document.planId : null;
}

/** Contract input of a plan's typed part: what the card renders before it fetches live state. */
export function planPartInput(plan: PlanView): Record<string, unknown> {
  return {
    planId: plan.id,
    title: plan.title,
    goal: plan.goal,
    contract: plan.contract,
    warnings: plan.warnings,
    tasks: plan.tasks.map((task) => ({
      localId: task.localId,
      title: task.title,
      repo: task.repo,
      dependsOn: task.dependsOn,
      ...(task.dependencyMode ? { dependencyMode: task.dependencyMode } : {}),
    })),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Text of MCP content blocks (`[{ type: "text", text }]`). */
function blocksText(blocks: readonly unknown[]): string {
  return blocks
    .map((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : "",
    )
    .join("");
}

/**
 * The JSON document a proposal tool returned. Harnesses report MCP results
 * differently: Claude Code as the content blocks (or their text), Codex as
 * the whole `CallToolResult` (`content`, `structured_content`).
 */
export function proposalToolDocument(output: unknown): Record<string, unknown> | null {
  if (isRecord(output)) {
    const structured = output.structuredContent ?? output.structured_content;
    if (isRecord(structured)) return structured;
    if (Array.isArray(output.content)) return proposalToolDocument(output.content);
    return output;
  }
  const text = Array.isArray(output)
    ? blocksText(output)
    : typeof output === "string"
      ? output
      : "";
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The proposal id of a successful proposal tool result, or null. */
export function proposalIdFromToolOutput(output: unknown): string | null {
  const document = proposalToolDocument(output);
  if (!document || document.ok !== true) return null;
  return typeof document.proposalId === "string" && document.proposalId !== ""
    ? document.proposalId
    : null;
}

/** Contract input of a proposal's typed part (`{ proposalId, rationale, ... }`). */
export function proposalPartInput(proposal: Proposal): Record<string, string | number | string[]> {
  const common = { proposalId: proposal.id, rationale: proposal.rationale ?? "" };
  switch (proposal.kind) {
    case "workspace_config":
      return { ...common, diff: proposal.payload.diff, baseHash: proposal.payload.baseHash };
    case "task":
      return {
        ...common,
        repo: proposal.payload.repo,
        title: proposal.payload.title,
        body: proposal.payload.body,
      };
    case "run_automation":
      return { ...common, automationId: proposal.payload.automationId };
    case "pr_feedback":
      return {
        ...common,
        repo: proposal.payload.repo,
        prNumber: proposal.payload.prNumber,
        prUrl: proposal.payload.prUrl,
        body: proposal.payload.body,
      };
    case "automation_prompt":
      return {
        ...common,
        automationId: proposal.payload.automationId,
        path: proposal.payload.path,
        automationIds: proposal.payload.automationIds,
        diff: proposal.payload.diff,
        baseHash: proposal.payload.baseHash,
      };
  }
}

/** A mapped proposal part, with the stored proposal it shows. */
export interface MappedProposalPart extends MappedToolCall {
  proposal?: Proposal;
}

/**
 * {@link ToolPartMapper} for assistant turns: proposal calls are deferred
 * and become typed parts when they succeed; every other call is a dynamic
 * tool part.
 *
 * @param lookup - Reads a stored proposal by id (null when unknown)
 * @param lookupPlan - Reads a stored plan by id (null when unknown)
 */
export function createProposalPartMapper(
  lookup: (proposalId: string) => Proposal | null,
  lookupPlan: (planId: string) => PlanView | null = () => null,
): ToolPartMapper<MappedProposalPart> {
  const generic = (call: ToolCall): MappedProposalPart => ({
    toolName: call.toolName,
    input: call.input,
    dynamic: true,
  });
  return {
    call: (call) => (isProposalTool(call.toolName) ? null : generic(call)),
    result: (call, output, isError) => {
      if (call.toolName === PROPOSE_PLAN_TOOL) {
        const planId = isError ? null : planIdFromToolOutput(output);
        let plan: PlanView | null = null;
        try {
          plan = planId ? lookupPlan(planId) : null;
        } catch {
          plan = null;
        }
        return plan
          ? { toolName: PLAN_PART_TOOL_NAME, input: planPartInput(plan), dynamic: false }
          : generic(call);
      }
      const kind = PROPOSAL_TOOLS[call.toolName];
      const proposalId = isError ? null : proposalIdFromToolOutput(output);
      if (!kind || !proposalId) return generic(call);
      let proposal: Proposal | null;
      try {
        proposal = lookup(proposalId);
      } catch {
        proposal = null;
      }
      if (!proposal || proposal.kind !== kind) return generic(call);
      return {
        toolName: PROPOSAL_PART_TOOL_NAMES[kind],
        input: proposalPartInput(proposal),
        dynamic: false,
        proposal,
      };
    },
  };
}
