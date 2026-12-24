/**
 * Flags mode: when no agent is configured, Claude Code is not usable, and
 * exactly one other supported agent is installed and signed in, use it. The
 * wizard asks instead (`worker-init-host.ts`). Several ready agents, or none,
 * keep the default behaviour: the harness check reports what is missing.
 */

import { existsSync } from "fs";

import { parseEnvFile } from "../workspace/env";
import { workspaceEnvPath } from "../workspace/paths";
import { findAgentReuseOffer, saveAgentHarness } from "./agent-reuse";
import type { AppliedWrite } from "./worker-init-noninteractive-apply";
import type { InitCheck } from "./worker-init-noninteractive-types";
import type { FlagsRun } from "./worker-init-run";

/**
 * Save the only ready agent as `AGENT_HARNESS` in the workspace `.env` and
 * report it as a check. Writes are recorded on the run so a failed input
 * check restores them like the plan's own writes.
 */
export function pickReadyAgent(run: FlagsRun): void {
  const { workspaceDir } = run;
  const envPath = workspaceEnvPath(workspaceDir);
  const env = {
    ...run.processEnv,
    ...(existsSync(envPath) ? parseEnvFile(envPath) : {}),
    ...run.plan?.credentialEnv,
  };
  const offer = findAgentReuseOffer(env, run.deps.agentReuse);
  const [choice, ...others] = offer?.ready ?? [];
  if (!offer || !choice || others.length > 0) return;
  let write: AppliedWrite;
  try {
    write = { path: envPath, ...saveAgentHarness(envPath, choice.name) };
  } catch (error) {
    run.report.warnings.push(
      `Could not save AGENT_HARNESS=${choice.name}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  run.writes.push(write);
  if (!run.report.filesWritten.includes(envPath)) run.report.filesWritten.push(envPath);
  const why = offer.defaultProblem === "missing" ? "is not installed" : "is not signed in";
  run.log(
    `🤖 Claude Code ${why}; using ${choice.displayName} (signed in): AGENT_HARNESS=${choice.name}`,
  );
  run.agentCheck = {
    name: "agent-selected",
    label: "Agent selected",
    status: "pass",
    message: `Claude Code ${why}; saved AGENT_HARNESS=${choice.name} (${choice.displayName}, signed in) to ${envPath}`,
  } satisfies InitCheck;
}
