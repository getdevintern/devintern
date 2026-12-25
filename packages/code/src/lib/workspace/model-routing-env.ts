/** The model routing rules a worker passes to one task process. */

import { primaryHarnessName } from "../agent/selection";
import type { AgentSelection } from "../agent/selection";
import type { TaskModelRoutingRule } from "../agent/model-routing";
import type { WorkspaceConfig } from "./config";
import { parseEnvFile } from "./env";
import { workspaceEnvPath } from "./paths";

/**
 * Value for `MODEL_ROUTING_ENV`, or undefined when no rule may apply: there are
 * none, or the task was queued with its own harness or model. That choice
 * reaches the task as `<HARNESS>_MODEL`, where it looks like a default, so only
 * the worker can tell.
 *
 * A rule without a harness gets the workspace's first one. A repo or team with
 * its own `AGENT_HARNESS` does not change what the rule's model names mean.
 */
export function modelRoutingEnvValue(
  config: Pick<WorkspaceConfig, "modelRouting">,
  workspaceDir: string,
  selection: AgentSelection | undefined,
): string | undefined {
  const rules = config.modelRouting ?? [];
  if (rules.length === 0 || selection?.harness || selection?.model) return undefined;
  const primary = primaryHarnessName(
    parseEnvFile(workspaceEnvPath(workspaceDir)).AGENT_HARNESS ?? process.env.AGENT_HARNESS,
  );
  const resolved: TaskModelRoutingRule[] = rules.map((rule) => ({
    ...rule,
    harness: rule.harness ?? primary,
  }));
  return JSON.stringify(resolved);
}
