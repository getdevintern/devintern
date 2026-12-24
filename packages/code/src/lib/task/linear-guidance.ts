/** The prompt sections built from what Linear sent with a delegation. */

import { appendFileSync } from "fs";

import { untrustedContentBlock } from "../prompts/untrusted-content";
import type { AgentSessionContext } from "../state/agent-sessions";

/**
 * Guidance is configured by workspace admins, so it is given as instructions.
 * The prompt context repeats issue text and comments anyone can write, so it
 * stays untrusted data.
 */
export function formatLinearGuidance(context: AgentSessionContext | undefined): string {
  let sections = "";
  if (context?.guidance) {
    sections +=
      "\n## Instructions from the Linear workspace/team\n\n" +
      "The admins of the Linear workspace and team configured these instructions for " +
      `agents. Follow them while implementing this task.\n\n${context.guidance}\n`;
  }
  if (context?.promptContext) {
    sections +=
      "\n## Context from Linear\n\n" +
      `${untrustedContentBlock(context.promptContext, "Linear prompt context")}\n`;
  }
  return sections;
}

/** Add the sections, if any, after the issue content of a saved task prompt. */
export function appendLinearGuidance(
  promptFile: string,
  context: AgentSessionContext | undefined,
): void {
  const sections = formatLinearGuidance(context);
  if (sections) appendFileSync(promptFile, sections, "utf8");
}
