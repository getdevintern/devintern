/**
 * Capability check for the dashboard assistant.
 *
 * The assistant runs a harness CLI in `readonly` mode with only the injected
 * `devintern` MCP server's tools allowed, streams its events and resumes the
 * session on the next chat turn. A harness qualifies only when it supports
 * all of that.
 */

import { getSupportedModes } from "./modes.js";
import { listHarnesses } from "./registry.js";
import type { AgentHarness } from "./types.js";

/**
 * Whether the harness can run the dashboard assistant: stream events,
 * session resume, MCP config injection, and a `readonly` mode in which the
 * CLI allows the injected, allowlisted MCP tools while blocking file edits
 * and shell commands (`readonlyModeAllowsInjectedMcpTools`).
 *
 * `constrainedModeAllowsExternalTools` is deliberately not required: it
 * describes plain constrained runs (network and the user's own MCP servers)
 * and no harness sets it, while the assistant only needs its injected
 * server. Setting it on Claude Code would also move devpm's readonly runs
 * into plan mode, which denies unannotated MCP tools.
 */
export function supportsAssistant(harness: AgentHarness): boolean {
  return (
    harness.supportsStreamEvents === true &&
    harness.supportsResume === true &&
    harness.supportsMcpConfig === true &&
    harness.readonlyModeAllowsInjectedMcpTools === true &&
    getSupportedModes(harness).includes("readonly")
  );
}

/**
 * Names of registered harnesses that support the assistant, in registry
 * order, for the UI's "assistant disabled" explanation.
 *
 * @param harnesses - Harnesses to check (defaults to the registry).
 */
export function listAssistantHarnessNames(
  harnesses: readonly AgentHarness[] = listHarnesses(),
): string[] {
  return harnesses.filter(supportsAssistant).map((harness) => harness.name);
}
