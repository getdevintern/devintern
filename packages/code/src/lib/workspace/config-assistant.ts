/**
 * `[assistant]` settings for the dashboard assistant, split out of `config.ts`
 * to keep it within its file-length budget. Reloadable: the dashboard reads
 * the live value for every chat turn.
 */

import { getHarness, isAgentEffort } from "@devintern/agent-harness";

import { asTable, readOptionalBoolean, readOptionalInteger, readString } from "./config-readers";
import type { AssistantSettings } from "./config-types";

/** Default number of assistant turns that may run at once across all chats. */
export const DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS = 2;

const ASSISTANT_KEYS = new Set([
  "harness",
  "enabled",
  "model",
  "effort",
  "max_concurrent_turns",
  "allow_unsandboxed",
  "auto_apply",
]);

/** Parse the optional `[assistant]` table; every key is optional. */
export function parseAssistantSection(
  document: Record<string, unknown>,
  errors: string[],
): AssistantSettings {
  const table = asTable(document.assistant, "[assistant]", errors);
  for (const key of Object.keys(table)) {
    if (!ASSISTANT_KEYS.has(key)) {
      errors.push(
        `[assistant].${key} is not supported; known keys: ${[...ASSISTANT_KEYS].join(", ")}.`,
      );
    }
  }
  const harness = readString(table, "harness", "[assistant]", errors);
  if (harness !== undefined && getHarness(harness) === undefined) {
    errors.push(`[assistant].harness "${harness}" is not a known agent harness.`);
  }
  const effort = readString(table, "effort", "[assistant]", errors);
  if (effort !== undefined && !isAgentEffort(effort)) {
    errors.push(`[assistant].effort must be one of low, medium, high.`);
  }
  const maxConcurrentTurns = readOptionalInteger(
    table,
    "max_concurrent_turns",
    "[assistant]",
    errors,
    {
      min: 1,
      max: 16,
      message: "[assistant].max_concurrent_turns must be an integer from 1 to 16.",
    },
  );
  const canonicalHarness = harness === undefined ? undefined : getHarness(harness)?.name;
  const model = readString(table, "model", "[assistant]", errors);
  return {
    enabled: readOptionalBoolean(table, "enabled", "[assistant]", errors) ?? true,
    ...(canonicalHarness ? { harness: canonicalHarness } : {}),
    ...(model ? { model } : {}),
    ...(effort && isAgentEffort(effort) ? { effort } : {}),
    maxConcurrentTurns: maxConcurrentTurns ?? DEFAULT_ASSISTANT_MAX_CONCURRENT_TURNS,
    allowUnsandboxed:
      readOptionalBoolean(table, "allow_unsandboxed", "[assistant]", errors) ?? false,
    autoApply: readOptionalBoolean(table, "auto_apply", "[assistant]", errors) ?? false,
  };
}
