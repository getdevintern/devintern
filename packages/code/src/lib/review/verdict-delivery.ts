import { untrustedContentBlock } from "../prompts/untrusted-content";

/**
 * Tools switched off for turns whose verdict is parsed from the final message.
 * Claude Code's `ReportFindings` sends review output to a channel that never
 * reaches stdout, so the JSON verdict would be missing.
 */
export const VERDICT_DISALLOWED_TOOLS = ["ReportFindings"] as const;

/** Appended to JSON-verdict prompts: the verdict must be the final message text. */
export const VERDICT_DELIVERY_NOTE =
  "The JSON object must be the final text of your response. Do not report findings through any tool (such as ReportFindings): tool-based reports are not read and count as no verdict.";

/** Short follow-up prompt used when a verdict reply contained no parseable JSON. */
export function buildVerdictFollowUpPrompt(previousOutput: string): string {
  const tail = previousOutput.trim().slice(-4000);
  return `Your previous review reply did not contain the required JSON verdict. Using only the review below, reply with the JSON object and nothing else. Do not use any tools, and do not report through ReportFindings; the JSON must be the final text of your reply.\n\n${untrustedContentBlock(tail, "previous review reply")}`;
}
