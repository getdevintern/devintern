/**
 * Helpers for the extras an ad-hoc task can carry beyond its prompt: attached
 * files stored next to the prompt, and the stored harness/model/effort.
 */

import { isAgentEffort } from "@devintern/agent-harness";

import type { AgentSelection } from "../agent/selection";

/**
 * Directory holding the files attached to one ad-hoc task: a sibling of its
 * (uniquely named) markdown prompt, so pruning the row can remove both.
 *
 * @param taskFile - Absolute path of the task's markdown prompt
 */
export function injectedAttachmentsDir(taskFile: string): string {
  return `${taskFile.replace(/\.md$/, "")}.attachments`;
}

/**
 * Decode the stored agent selection columns; an unknown effort reads as unset.
 *
 * @returns `{ agent }` when any field is set, else `{}`
 */
export function decodeAgentSelection(
  harness: string | null | undefined,
  model: string | null | undefined,
  effort: string | null | undefined,
): { agent?: AgentSelection } {
  const agent: AgentSelection = {
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    ...(isAgentEffort(effort) ? { effort } : {}),
  };
  return Object.keys(agent).length > 0 ? { agent } : {};
}
