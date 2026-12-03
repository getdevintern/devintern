/**
 * Capability check for the dashboard assistant.
 *
 * The assistant runs a harness CLI in its default mode (inside the worker's
 * agent sandbox), streams its events, injects the `devintern` MCP server and
 * resumes the session on the next chat turn. A harness qualifies only when it
 * supports all of that.
 */

import { listHarnesses } from "./registry.js";
import type { AgentHarness } from "./types.js";

/**
 * Whether the harness can run the dashboard assistant: stream events,
 * session resume and MCP config injection.
 *
 * Read-only mode is deliberately not required: assistant turns run in the
 * default mode and the agent sandbox is the boundary. The read-only support
 * itself (`readonlyModeAllowsInjectedMcpTools`) stays for other callers.
 */
export function supportsAssistant(harness: AgentHarness): boolean {
  return (
    harness.supportsStreamEvents === true &&
    harness.supportsResume === true &&
    harness.supportsMcpConfig === true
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
