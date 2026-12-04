/** How a plan's shared contract is attached to each task's brief. */

/** Heading of the contract section appended to every task brief. */
export function contractHeading(planTitle: string): string {
  return `## Shared contract for plan ${planTitle}`;
}

/**
 * The body an enqueued plan task gets: its own brief, then the plan's shared
 * contract under a fixed heading.
 */
export function composeTaskBody(planTitle: string, brief: string, contract: string): string {
  const own = brief.trimEnd();
  const shared = contract.trim();
  if (!shared) return own;
  return `${own}\n\n${contractHeading(planTitle)}\n\n${shared}\n`;
}
