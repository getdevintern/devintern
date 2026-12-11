/**
 * A run's own harness chain: an `AGENT_HARNESS` set by a repo or team env
 * layer that differs from the workspace-level value.
 *
 * The env composition marks such a run with {@link RUN_HARNESS_CHAIN_ENV}, and
 * the worker then picks and fails over within that chain instead of its own.
 * Windows and cooldowns stay shared, keyed by harness name.
 */

import { parseHarnessList } from "@devintern/agent-harness";

import type { AgentSelection } from "./selection";

type Env = Record<string, string | undefined>;

/** Comma-separated canonical harness names of a run's own chain. */
export const RUN_HARNESS_CHAIN_ENV = "DEVINTERN_RUN_HARNESS_CHAIN";

/** The run's own chain, or undefined when it follows the worker's chain. */
export function runHarnessChain(env: Env): string[] | undefined {
  const raw = env[RUN_HARNESS_CHAIN_ENV];
  return raw ? parseHarnessList(raw) : undefined;
}

/**
 * The chain a repo/team value selects, or undefined when it is unset or names
 * the same chain as the workspace-level value.
 *
 * @param layerValue - `AGENT_HARNESS` from the repo/team layers.
 * @param workspaceValue - `AGENT_HARNESS` of the workspace `.env` or process.
 */
export function overridingHarnessChain(
  layerValue: string | undefined,
  workspaceValue: string | undefined,
): string[] | undefined {
  if (!layerValue?.trim()) return undefined;
  const chain = parseHarnessList(layerValue);
  return chain.join(",") === parseHarnessList(workspaceValue).join(",") ? undefined : chain;
}

/**
 * Mark a composed run env with its own harness chain, or clear a stale mark.
 *
 * When the override changes the primary harness, `AGENT_MODEL`, `AGENT_EFFORT`
 * and `AGENT_CLI_PATH` inherited from the workspace level were chosen for the
 * other agent and are dropped, as for a pinned job. Values the repo or team
 * layers set themselves are kept, as are `<HARNESS>_MODEL` / `_CLI_PATH`.
 *
 * Mutates `env`.
 *
 * @param env - Fully composed run environment.
 * @param sources.layers - Repo and team values only, merged in precedence order.
 * @param sources.workspaceHarness - Workspace-level `AGENT_HARNESS`.
 * @param sources.selection - Job selection; a pinned `harness` wins over the layers.
 */
export function applyRunHarnessChain(
  env: Env,
  sources: {
    layers: Env;
    workspaceHarness: string | undefined;
    selection?: AgentSelection;
  },
): void {
  const { layers, workspaceHarness, selection } = sources;
  delete env[RUN_HARNESS_CHAIN_ENV];
  if (selection?.harness) return;
  const chain = overridingHarnessChain(layers.AGENT_HARNESS, workspaceHarness);
  if (!chain) return;
  env[RUN_HARNESS_CHAIN_ENV] = chain.join(",");
  if (chain[0] === parseHarnessList(workspaceHarness)[0]) return;
  if (layers.AGENT_MODEL === undefined) delete env.AGENT_MODEL;
  if (layers.AGENT_EFFORT === undefined && !selection?.effort) delete env.AGENT_EFFORT;
  if (layers.AGENT_CLI_PATH === undefined) delete env.AGENT_CLI_PATH;
}
