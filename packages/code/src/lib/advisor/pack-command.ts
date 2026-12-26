/** The command that installs a suggested pack. */

import { shellQuote } from "../account/worker-pilot";
import type { AdvisorOpportunity } from "./types";

/**
 * @param workspaceFlag - ` --workspace <path>` when it is not the default workspace, or empty
 * @returns The command, or null for an opportunity that is not a pack
 */
export function addPackCommand(
  { action, repo }: Pick<AdvisorOpportunity, "action" | "repo">,
  workspaceFlag: string,
): string | null {
  if (action.kind !== "add_pack") return null;
  const id = action.automationId ? ` --id ${shellQuote(action.automationId)}` : "";
  return `devintern automations add ${shellQuote(action.packId)} --repo ${shellQuote(repo)}${id}${workspaceFlag}`;
}
