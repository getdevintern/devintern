/**
 * Round numbers for agent roles that repeat within one delivery (verify, its
 * fixes, implementation retries), so each harness transcript gets its own
 * label such as `verify #2` instead of a shared role name.
 */

/** Rounds run so far, keyed by role. */
export type AgentRounds = Map<string, number>;

/** Start the next round of a role and return its number (1-based). */
export function nextAgentRound(state: { agentRounds: AgentRounds }, role: string): number {
  const round = (state.agentRounds.get(role) ?? 0) + 1;
  state.agentRounds.set(role, round);
  return round;
}

/** The latest round of a role, or 1 before it has run. */
export function currentAgentRound(state: { agentRounds: AgentRounds }, role: string): number {
  return state.agentRounds.get(role) ?? 1;
}
