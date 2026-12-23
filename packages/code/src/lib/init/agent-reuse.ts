/**
 * Reuse an agent CLI that is already installed and signed in.
 *
 * Setup assumes Claude Code. When no harness is configured and Claude Code is
 * missing or signed out, another supported agent that is installed and signed
 * in is offered instead. This module only looks: it never installs an agent or
 * runs its login. The sign-in check itself is `agent/agent-sign-in`.
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";

import { upsertEnvVars } from "@devintern/utils";

import { SIGN_IN_AGENTS, signInOf } from "../agent/agent-sign-in";
import type { SignInAgent, SignInDeps } from "../agent/agent-sign-in";
import { writeSecretFile } from "../utils/secret-file";

type Env = Record<string, string | undefined>;

/** Injectable process and file access for tests. */
export interface AgentReuseDeps extends SignInDeps {
  /** Resolves an executable (a name on PATH or a path); defaults to a PATH lookup over `env`. */
  which?: (command: string, env: Env) => string | null;
}

function defaultWhich(command: string, env: Env): string | null {
  if (command.includes("/")) return existsSync(command) ? command : null;
  return Bun.which(command, { PATH: env.PATH ?? "" });
}

function cliCommand(agent: SignInAgent, env: Env): string {
  const prefix = agent.name.toUpperCase().replace(/-/g, "_");
  return (
    env[`${prefix}_CLI_PATH`] ||
    (agent.name === "claude-code" && env.CLAUDE_CLI_PATH) ||
    agent.binary
  );
}

/** An agent the host can run right away. */
export interface ReadyAgent {
  name: string;
  displayName: string;
}

/** What the host check found about the default agent and the alternatives. */
export interface AgentReuseOffer {
  /** Installed and signed in agents other than the default, in the documented order. */
  ready: ReadyAgent[];
  /** Why the default agent is not usable. */
  defaultProblem: "missing" | "not-signed-in";
}

/**
 * Why the default agent (Claude Code) is not usable, or null when it works,
 * cannot be told apart from working, or the configuration is explicit (any
 * `AGENT_HARNESS` or CLI path override is the user's own choice).
 */
export function defaultAgentProblem(
  env: Env,
  deps: AgentReuseDeps = {},
): AgentReuseOffer["defaultProblem"] | null {
  if (env.AGENT_HARNESS?.trim() || env.AGENT_CLI_PATH?.trim()) return null;
  const which = deps.which ?? defaultWhich;
  const fallback = SIGN_IN_AGENTS[0];
  if (!fallback) return null;
  const defaultCommand = cliCommand(fallback, env);
  if (!which(defaultCommand, env)) return "missing";
  return signInOf(fallback, defaultCommand, env, deps) === "not-signed-in" ? "not-signed-in" : null;
}

/**
 * An alternative to offer, or null when the configuration is explicit, the
 * default agent works (or cannot be told apart from working), or no other
 * agent is both installed and signed in.
 *
 * @param env - The worker's environment (process env plus the workspace `.env`).
 */
export function findAgentReuseOffer(env: Env, deps: AgentReuseDeps = {}): AgentReuseOffer | null {
  const defaultProblem = defaultAgentProblem(env, deps);
  if (!defaultProblem) return null;
  const which = deps.which ?? defaultWhich;
  const ready: ReadyAgent[] = [];
  for (const agent of SIGN_IN_AGENTS.slice(1)) {
    const command = cliCommand(agent, env);
    if (!which(command, env)) continue;
    if (signInOf(agent, command, env, deps) === "signed-in") {
      ready.push({ name: agent.name, displayName: agent.displayName });
    }
  }
  return ready.length > 0 ? { ready, defaultProblem } : null;
}

/**
 * Save `AGENT_HARNESS` to the workspace `.env`, the way a manual choice is
 * stored (other lines are kept).
 *
 * @returns The file's content before and after, for rolling the write back
 */
export function saveAgentHarness(
  envPath: string,
  harness: string,
): { previous: string | null; written: string } {
  const previous = existsSync(envPath) ? readFileSync(envPath, "utf8") : null;
  const written = upsertEnvVars(previous ?? "", { AGENT_HARNESS: harness });
  mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 });
  writeSecretFile(envPath, written);
  return { previous, written };
}
