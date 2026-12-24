/**
 * Which harness runs the assistant, and the live `[assistant]` settings.
 *
 * Selection: `[assistant].harness` when it supports the assistant; otherwise
 * the first entry of the worker's harness chain (`AGENT_HARNESS`, default
 * harness first, then its failover entries) that does; otherwise the
 * assistant is disabled with a reason naming the harnesses that would work.
 */

import { existsSync, statSync } from "fs";

import {
  getHarness,
  getHarnessCliCommand,
  listAssistantHarnessNames,
  parseHarnessList,
  supportsAssistant,
} from "@devintern/agent-harness";
import type { AgentHarness } from "@devintern/agent-harness";

import { resolveHarnessChainSource } from "../observability/harness-pause";
import { parseAssistantSection } from "../workspace/config-assistant";
import { loadWorkspaceConfig } from "../workspace/config";
import type { AssistantSettings } from "../workspace/config-types";
import { parseEnvFile } from "../workspace/env";
import { workspaceConfigPath, workspaceEnvPath } from "../workspace/paths";

/** Outcome of harness selection. */
export type AssistantSelection =
  | { enabled: true; harness: AgentHarness }
  | { enabled: false; reason: string };

/** The part of the workspace the assistant reads for each turn. */
export interface AssistantWorkspaceView {
  settings: AssistantSettings;
  /** Registered checkouts outside the workspace home (`[[repos]] path`), read-only to the agent. */
  checkoutPaths: string[];
}

function displayList(names: readonly string[]): string {
  return names.length > 0 ? names.join(", ") : "none";
}

/**
 * Pick the assistant harness.
 *
 * @param settings - Live `[assistant]` settings
 * @param chain - Worker harness chain, priority first (canonical names)
 * @param supported - Names of harnesses that support the assistant
 */
export function selectAssistantHarness(
  settings: AssistantSettings,
  chain: readonly string[],
  supported: readonly string[] = listAssistantHarnessNames(),
): AssistantSelection {
  if (!settings.enabled) {
    return { enabled: false, reason: "The assistant is turned off ([assistant] enabled = false)." };
  }
  const usable = (name: string): AgentHarness | null => {
    const harness = getHarness(name);
    return harness && supportsAssistant(harness) && supported.includes(harness.name)
      ? harness
      : null;
  };
  const preferred = settings.harness ? usable(settings.harness) : null;
  if (preferred) return { enabled: true, harness: preferred };
  for (const name of chain) {
    const harness = usable(name);
    if (harness) return { enabled: true, harness };
  }
  const configured = settings.harness
    ? `[assistant] harness "${settings.harness}" and the worker's harness chain (${chain.join(" → ")})`
    : `the worker's harness chain (${chain.join(" → ")})`;
  return {
    enabled: false,
    reason:
      `No harness in ${configured} supports the assistant. ` +
      `Supported harnesses: ${displayList(supported)}. ` +
      `Set [assistant] harness in workspace.toml or add one to AGENT_HARNESS.`,
  };
}

/** The worker's harness chain as configured for `workspaceDir`. */
export function workerHarnessChain(workspaceDir: string): string[] {
  return parseHarnessList(resolveHarnessChainSource(workspaceDir).raw);
}

/**
 * The CLI command or path an assistant or supervisor turn of `harness` runs,
 * matching worker tasks: `AGENT_CLI_PATH` names the binary of the chain's first
 * entry only; any other harness uses its own `<HARNESS>_CLI_PATH` or default.
 *
 * The workspace `.env` wins over the process env, as for the chain itself: a
 * standalone `devintern dashboard` does not load that file into its env.
 */
export function turnCliCommand(harness: AgentHarness, workspaceDir: string): string {
  if (harness.name === workerHarnessChain(workspaceDir)[0]) {
    let fromWorkspace: string | undefined;
    try {
      fromWorkspace = parseEnvFile(workspaceEnvPath(workspaceDir)).AGENT_CLI_PATH;
    } catch {
      fromWorkspace = undefined;
    }
    const override = fromWorkspace ?? process.env.AGENT_CLI_PATH;
    if (override) return override;
  }
  return getHarnessCliCommand(harness);
}

/**
 * Read `[assistant]` (and the registered checkouts) from `workspace.toml`,
 * re-reading only when the file changes. Like the worker's hot reload, an
 * invalid edit keeps the last valid settings; a missing file means defaults.
 */
export function workspaceFileView(workspaceDir: string): () => AssistantWorkspaceView {
  const path = workspaceConfigPath(workspaceDir);
  const defaults: AssistantWorkspaceView = {
    settings: parseAssistantSection({}, []),
    checkoutPaths: [],
  };
  let last = defaults;
  let lastStamp = "";
  return () => {
    if (!existsSync(path)) return defaults;
    let stamp: string;
    try {
      const stat = statSync(path);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return last;
    }
    if (stamp === lastStamp) return last;
    lastStamp = stamp;
    try {
      const config = loadWorkspaceConfig(path);
      last = {
        settings: config.assistant,
        checkoutPaths: config.repos.flatMap((repo) => (repo.path ? [repo.path] : [])),
      };
    } catch {
      // Invalid edit: keep the last valid settings, as the worker reload does.
    }
    return last;
  };
}
