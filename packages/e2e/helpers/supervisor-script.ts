/**
 * Install `fake-supervisor-agent.ts` into a prepared {@link WorkerFixture} and
 * read back what its supervisor turns did.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { WorkerFixture } from "./worker";

/** Supervisor turns refuse to run without a sandbox unless the workspace opts in. */
export const UNSANDBOXED_ASSISTANT_TOML = "[assistant]\nallow_unsandboxed = true";

export interface SupervisorScript {
  /** The first task run whose prompt carries this alphanumeric marker fails. */
  failOnceMarker?: string;
  /** One entry per supervisor turn, in order; a turn past the last one fails. */
  turns: Array<{
    calls: Array<{ tool: string; arguments?: Record<string, unknown> }>;
    /** The agent's closing text. */
    reply: string;
  }>;
}

export type SupervisorLogEntry =
  | { kind: "turn"; prompt: string; flags: string[] }
  | { kind: "tools"; names: string[] }
  | { kind: "call"; tool: string; isError: boolean; text: string };

const scriptPath = (worker: WorkerFixture) => join(worker.root, "supervisor-script.json");

/**
 * Make the worker's agent the supervisor agent. Call after `prepare`, before
 * `start`. Supervisor turns ignore `AGENT_CLI_PATH`, so it is also installed as
 * `CLAUDE_CLI_PATH` and as `claude` first on `PATH`: an installed Claude Code
 * must never be reached.
 */
export function installSupervisorAgent(worker: WorkerFixture, script: SupervisorScript): void {
  const bin = join(worker.root, "bin");
  mkdirSync(bin);
  const agent = join(bin, "claude");
  const source = resolve(import.meta.dir, "fake-supervisor-agent.ts");
  writeFileSync(agent, `#!/usr/bin/env bun\nimport ${JSON.stringify(source)};\n`);
  chmodSync(agent, 0o700);
  writeFileSync(scriptPath(worker), JSON.stringify(script));
  worker.env.PATH = [bin, worker.env.PATH].join(delimiter);
  worker.env.AGENT_CLI_PATH = agent;
  worker.env.CLAUDE_CLI_PATH = agent;
  worker.env.E2E_SUPERVISOR_SCRIPT = scriptPath(worker);
}

export function supervisorLog(worker: WorkerFixture): SupervisorLogEntry[] {
  const path = `${scriptPath(worker)}.log`;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SupervisorLogEntry);
}

/** The log entries of one kind, oldest first. */
export function supervisorEntries<K extends SupervisorLogEntry["kind"]>(
  worker: WorkerFixture,
  kind: K,
): Array<Extract<SupervisorLogEntry, { kind: K }>> {
  return supervisorLog(worker).filter(
    (entry): entry is Extract<SupervisorLogEntry, { kind: K }> => entry.kind === kind,
  );
}
