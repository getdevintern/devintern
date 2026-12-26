/**
 * Automation entries as MCP tools return them: a short preview and the length
 * instead of the prompt text. The full text of every automation in one result
 * grows past what MCP clients accept, so agents read one prompt at a time with
 * `get_automation_prompt`.
 */

import { z } from "zod";

/** Longest preview, in characters, not counting the ellipsis. */
const PREVIEW_CHARS = 120;

/** Output schema fields that stand in for `prompt`. */
export const PROMPT_PREVIEW_FIELDS = {
  promptPreview: z
    .string()
    .describe("Start of the prompt on one line; full text: get_automation_prompt"),
  promptChars: z.number().describe("Length of the full prompt in characters"),
  promptFile: z.string().optional(),
  promptError: z.string().optional().describe("Why the prompt file could not be read"),
};

/** Replace an entry's `prompt` with `promptPreview` and `promptChars`. */
export function withPromptPreview<T extends { prompt: string }>(entry: T) {
  const { prompt, ...rest } = entry;
  const chars = Array.from(prompt.trim().replace(/\s+/g, " "));
  const start = chars.slice(0, PREVIEW_CHARS).join("");
  return {
    ...rest,
    promptPreview: chars.length > PREVIEW_CHARS ? `${start.trimEnd()}…` : start,
    promptChars: prompt.length,
  };
}
