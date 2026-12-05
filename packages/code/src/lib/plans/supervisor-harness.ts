/**
 * Which harness runs supervisor turns: `[orchestrator] harness` when it
 * supports the assistant plumbing, otherwise the assistant's own selection
 * (`[assistant] harness`, then the worker's harness chain).
 */

import type { AgentHarness } from "@devintern/agent-harness";

import { selectAssistantHarness } from "../assistant/selection";
import type { AssistantSettings, OrchestratorSettings } from "../workspace/config-types";

/** Outcome of picking the supervisor's harness. */
export type SupervisorHarnessSelection =
  | { enabled: true; harness: AgentHarness; ownHarness: boolean }
  | { enabled: false; reason: string };

/**
 * Pick the harness for supervisor turns.
 *
 * @param orchestrator - Live `[orchestrator]` settings
 * @param assistant - Live `[assistant]` settings (its `enabled` flag is ignored:
 *   plans are supervised even when the chat assistant is off)
 * @param chain - Worker harness chain, priority first
 * @param supported - Names of harnesses that support the assistant plumbing
 */
export function selectSupervisorHarness(
  orchestrator: Pick<OrchestratorSettings, "harness">,
  assistant: AssistantSettings,
  chain: readonly string[],
  supported?: readonly string[],
): SupervisorHarnessSelection {
  if (orchestrator.harness) {
    const own = selectAssistantHarness(
      { ...assistant, enabled: true, harness: orchestrator.harness },
      [],
      supported,
    );
    if (own.enabled && own.harness.name === orchestrator.harness) {
      return { enabled: true, harness: own.harness, ownHarness: true };
    }
  }
  const selected = selectAssistantHarness({ ...assistant, enabled: true }, chain, supported);
  return selected.enabled
    ? { enabled: true, harness: selected.harness, ownHarness: false }
    : { enabled: false, reason: selected.reason };
}
