/**
 * `[orchestrator]` settings for the plan supervisor, split out of `config.ts`
 * to keep it within its file-length budget. Reloadable: the supervisor reads
 * the live value on every pass.
 */

import { getHarness } from "@devintern/agent-harness";

import { asTable, readOptionalBoolean, readOptionalInteger, readString } from "./config-readers";
import type { OrchestratorSettings } from "./config-types";

/** Default supervisor turns one plan may use. */
export const DEFAULT_MAX_SUPERVISOR_TURNS = 10;
/** Default supervisor turns one plan task may use. */
export const DEFAULT_MAX_TURNS_PER_TASK = 3;
/** Default automatic retries of one task after a temporary failure. */
export const DEFAULT_MAX_AUTO_RETRIES = 2;

/** Whether each finished plan task is checked against its brief by default. */
export const DEFAULT_CONFORMANCE_REVIEW = true;

const ORCHESTRATOR_KEYS = new Set([
  "max_supervisor_turns",
  "max_turns_per_task",
  "max_auto_retries",
  "harness",
  "conformance_review",
]);

/** Parse the optional `[orchestrator]` table; every key is optional. */
export function parseOrchestratorSection(
  document: Record<string, unknown>,
  errors: string[],
): OrchestratorSettings {
  const table = asTable(document.orchestrator, "[orchestrator]", errors);
  for (const key of Object.keys(table)) {
    if (!ORCHESTRATOR_KEYS.has(key)) {
      errors.push(
        `[orchestrator].${key} is not supported; known keys: ${[...ORCHESTRATOR_KEYS].join(", ")}.`,
      );
    }
  }
  const integer = (key: string, max: number) =>
    readOptionalInteger(table, key, "[orchestrator]", errors, {
      min: 0,
      max,
      message: `[orchestrator].${key} must be an integer from 0 to ${max}.`,
    });
  const harness = readString(table, "harness", "[orchestrator]", errors);
  if (harness !== undefined && getHarness(harness) === undefined) {
    errors.push(`[orchestrator].harness "${harness}" is not a known agent harness.`);
  }
  const canonicalHarness = harness === undefined ? undefined : getHarness(harness)?.name;
  const conformanceReview = readOptionalBoolean(
    table,
    "conformance_review",
    "[orchestrator]",
    errors,
  );
  return {
    conformanceReview: conformanceReview ?? DEFAULT_CONFORMANCE_REVIEW,
    maxSupervisorTurns: integer("max_supervisor_turns", 1000) ?? DEFAULT_MAX_SUPERVISOR_TURNS,
    maxTurnsPerTask: integer("max_turns_per_task", 100) ?? DEFAULT_MAX_TURNS_PER_TASK,
    maxAutoRetries: integer("max_auto_retries", 20) ?? DEFAULT_MAX_AUTO_RETRIES,
    ...(canonicalHarness ? { harness: canonicalHarness } : {}),
  };
}
