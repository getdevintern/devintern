/** Task descriptions of the demo runs (see `seed.ts`); the UI derives titles from them. */

import { parseWorkspaceConfig } from "../../../code/src/lib/workspace/config";
import { FEATURED, FEATURED_DESCRIPTION } from "./seed-featured";

/**
 * What the worker would record as a run's description: the ticket text, or the
 * prompt for an automation run.
 *
 * @param workspaceToml - Demo workspace config that defines the automations
 */
export function createRunDescriptions(
  workspaceToml: string,
): (run: { key?: string; automation?: string; title?: string }) => string | undefined {
  const prompts = new Map(
    parseWorkspaceConfig(workspaceToml).automations.map(({ id, prompt }) => [id, prompt]),
  );
  return (run) => {
    if (run.key === FEATURED) return FEATURED_DESCRIPTION;
    if (run.automation) return prompts.get(run.automation);
    if (!run.title) return undefined;
    return `# ${run.title}\n\nSee the ticket for context and acceptance criteria.`;
  };
}
