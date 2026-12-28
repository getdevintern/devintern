/**
 * Install `fake-supervisor-agent.ts` into a prepared {@link WorkerFixture} and
 * read back what its supervisor and reviewer turns did.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import type { WorkerFixture } from "./worker";

/** Supervisor turns refuse to run without a sandbox unless the workspace opts in. */
export const UNSANDBOXED_ASSISTANT_TOML = "[assistant]\nallow_unsandboxed = true";

interface ScriptedTurn {
  calls: Array<{ tool: string; arguments?: Record<string, unknown> }>;
  /** The agent's closing text; a reviewer's answer. */
  reply: string;
  /**
   * The CLI stops at a usage limit: it prints this line on stderr and exits 1,
   * making no calls.
   */
  usageLimit?: string;
}

/** Which turns of a script: the supervisor's, or the conformance reviewer's. */
export type ScriptedKind = "turns" | "reviews";

export interface SupervisorScript {
  /** The first task run whose prompt carries this alphanumeric marker fails. */
  failOnceMarker?: string;
  /** How many runs of the marked task fail; defaults to one. */
  failures?: number;
  /** What a failing run prints before it exits; the default is no temporary cause. */
  failureMessage?: string;
  /**
   * Every failing run after the first waits for this file, so a test can let the
   * turn that retried the task end before the task fails again.
   */
  failureGate?: string;
  /** One entry per supervisor turn, in order; a turn past the last one fails. */
  turns: ScriptedTurn[];
  /** The same for conformance reviews. */
  reviews?: ScriptedTurn[];
}

export type SupervisorLogEntry =
  | { kind: "turn"; prompt: string; flags: string[] }
  /** Reviews only: the diff file the prompt points to, as it was during the turn. */
  | { kind: "diff"; path: string; content: string }
  | { kind: "tools"; names: string[] }
  | { kind: "call"; tool: string; isError: boolean; text: string };

const scriptPath = (worker: WorkerFixture) => join(worker.root, "supervisor-script.json");

/**
 * Make the worker's agent the supervisor agent. Call after `prepare`, before
 * `start`. It is installed as `AGENT_CLI_PATH`, as `CLAUDE_CLI_PATH`, and as
 * `claude` first on `PATH`: an installed Claude Code must never be reached,
 * whichever of them a process consults.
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

/** Where a script's turns are logged; reviews never mix with supervisor turns. */
export const turnLogPath = (script: string, turns: ScriptedKind) => `${script}.${turns}.log`;

function readLog(path: string): SupervisorLogEntry[] {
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
  turns: ScriptedKind = "turns",
): Array<Extract<SupervisorLogEntry, { kind: K }>> {
  return readLog(turnLogPath(scriptPath(worker), turns)).filter(
    (entry): entry is Extract<SupervisorLogEntry, { kind: K }> => entry.kind === kind,
  );
}
